import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "@otn/db";
import {
  evidenceItems,
  rawArtifacts,
  sourceRecords,
  sourceRuns,
  sources,
  withConnectionRetry,
} from "@otn/db";
import { NormalizedSourceRecordSchema } from "@otn/domain";
import type { Logger } from "pino";
import type { ObjectStore } from "./object-store.js";
import type {
  BackfillWindow,
  RunContext,
  RunMetrics,
  SourceAdapter,
} from "./types.js";
import type { InvariantViolation } from "./invariants.js";
import { MONITORED_FILL_FIELDS } from "./health.js";
import { normalizedFingerprint, schemaFingerprint } from "./fingerprint.js";
import { persistSolicitation } from "./persist-solicitation.js";
import { isSolicitation } from "./types.js";

// Re-exported from its own module so the solicitation persist path can share it
// without a circular import back through the runner.
export { normalizedFingerprint };

export interface DeadLetterEntry {
  idempotencyKey: string;
  canonicalUrl: string;
  stage: "fetch" | "parse" | "persist";
  error: string;
}

export interface RunResult {
  sourceRunId: string;
  status: "succeeded" | "completed_with_errors" | "failed";
  metrics: RunMetrics;
  deadLetters: DeadLetterEntry[];
}

export interface RunSourceOptions {
  db: Db;
  adapter: SourceAdapter;
  objectStore: ObjectStore;
  logger: Logger;
  fixturesDir: string;
  userAgent: string;
  /** Default A: adapters only target official records; override for B-grade sources. */
  authorityGrade?: "A" | "B" | "C" | "D";
  /** Shadow mode runs a disabled source without enabling it. */
  allowDisabled?: boolean;
  backfill?: BackfillWindow;
}

/** The checkpoint a finished run records: advanced only when every item was read. */
export function checkpointToSave(
  errors: number,
  next: Record<string, unknown> | null,
  previous: Record<string, unknown> | null,
): Record<string, unknown> | null {
  return errors > 0 ? previous : (next ?? previous);
}

/**
 * True when this stored artifact produced no records AND the run that stored it
 * dead-lettered it after the fetch. Both halves matter: a report can be
 * legitimately empty, and a report's records can later move to a newer artifact.
 */
async function parseFailedBefore(
  db: Db,
  artifact: { id: string; sourceRunId: string | null },
  canonicalUrl: string,
): Promise<boolean> {
  if (!artifact.sourceRunId) return false;
  const [run] = await db
    .select({ metricsJson: sourceRuns.metricsJson })
    .from(sourceRuns)
    .where(eq(sourceRuns.id, artifact.sourceRunId));
  const failed = (run?.metricsJson as { deadLetters?: DeadLetterEntry[] } | null)?.deadLetters?.some(
    (d) => d.canonicalUrl === canonicalUrl && d.stage !== "fetch",
  );
  if (!failed) return false;
  const [record] = await db
    .select({ id: sourceRecords.id })
    .from(sourceRecords)
    .where(eq(sourceRecords.rawArtifactId, artifact.id))
    .limit(1);
  return record === undefined;
}

/**
 * Orchestrates one source run: discover → fetch → store immutable artifact →
 * parse → upsert normalized records + evidence. Idempotent: rerunning against
 * unchanged content stores nothing new and creates no duplicate records.
 */
export async function runSource(opts: RunSourceOptions): Promise<RunResult> {
  const { db, adapter, objectStore, fixturesDir, userAgent } = opts;
  const grade = opts.authorityGrade ?? "A";

  const [source] = await db
    .select()
    .from(sources)
    .where(eq(sources.key, adapter.key));
  if (!source) throw new Error(`source ${adapter.key} is not seeded in the database`);
  if (!source.enabled && !opts.allowDisabled) {
    throw new Error(`source ${adapter.key} is disabled — pass allowDisabled for shadow mode`);
  }

  const traceId = randomUUID();

  // Load the checkpoint from the most recent completed run (spec §5 —
  // paginated/checkpointed backfill with an overlap window).
  const [previousRun] = await db
    .select({ checkpointJson: sourceRuns.checkpointJson })
    .from(sourceRuns)
    .where(
      and(
        eq(sourceRuns.sourceId, source.id),
        inArray(sourceRuns.status, ["succeeded", "completed_with_errors"]),
        isNotNull(sourceRuns.checkpointJson),
      ),
    )
    .orderBy(desc(sourceRuns.startedAt))
    .limit(1);
  const previousCheckpoint =
    (previousRun?.checkpointJson as Record<string, unknown> | null) ?? null;

  const [run] = await db
    .insert(sourceRuns)
    .values({ sourceId: source.id, status: "running" })
    .returning({ id: sourceRuns.id });
  if (!run) throw new Error("failed to create source_runs row");

  const logger = opts.logger.child({
    sourceKey: adapter.key,
    sourceRunId: run.id,
    traceId,
  });

  let nextCheckpoint: Record<string, unknown> | null = null;
  const ctx: RunContext = {
    sourceKey: adapter.key,
    sourceRunId: run.id,
    traceId,
    logger,
    userAgent,
    fixturesDir,
    objectStore,
    checkpoint: previousCheckpoint,
    setCheckpoint: (cp) => {
      nextCheckpoint = cp;
    },
    backfill: opts.backfill ?? null,
  };

  const metrics: RunMetrics = {
    discovered: 0,
    fetched: 0,
    unchanged: 0,
    parsed: 0,
    rejected: 0,
    duplicate: 0,
    errors: 0,
    invariantViolations: 0,
  };
  const deadLetters: DeadLetterEntry[] = [];
  const invariantViolationDetails: (InvariantViolation & { canonicalUrl: string })[] = [];
  // D2 — per-run required-field fill instrumentation.
  const fillCounts: Record<string, number> = {};
  let fillTotal = 0;
  let runSchemaFingerprint: string | null = null;

  try {
    const items = await adapter.discover(ctx);
    metrics.discovered = items.length;
    logger.info({ discovered: items.length }, "discovery complete");

    for (const item of items) {
      let stage: DeadLetterEntry["stage"] = "fetch";
      try {
        const raw = await adapter.fetch(item, ctx);
        metrics.fetched++;

        // Immutable storage BEFORE parsing (spec §5).
        const put = await objectStore.putImmutable(
          adapter.key,
          raw.body,
          raw.contentType,
        );

        const [existingArtifact] = await db
          .select({ id: rawArtifacts.id, sourceRunId: rawArtifacts.sourceRunId })
          .from(rawArtifacts)
          .where(
            and(
              eq(rawArtifacts.sourceId, source.id),
              eq(rawArtifacts.canonicalUrl, item.canonicalUrl),
              eq(rawArtifacts.sha256, put.sha256),
            ),
          );

        // The artifact row is written BEFORE parsing, so its existence does not
        // mean it was ever read. Treating a failed parse as "unchanged" loses the
        // file for good and reports the next run as clean (2026-12-28: 9 Lewis
        // and 2 Centralia reports). Those are parsed again until they succeed.
        const retryFailedParse =
          existingArtifact !== undefined &&
          (await parseFailedBefore(db, existingArtifact, item.canonicalUrl));

        if (existingArtifact && !retryFailedParse) {
          // Same content seen before: nothing to parse, refresh last-seen.
          metrics.unchanged++;
          await db
            .update(sourceRecords)
            .set({ lastSeenAt: raw.retrievedAt })
            .where(eq(sourceRecords.rawArtifactId, existingArtifact.id));
          continue;
        }

        const [artifact] = existingArtifact
          ? [{ id: existingArtifact.id }]
          : await db
          .insert(rawArtifacts)
          .values({
            sourceId: source.id,
            sourceRunId: run.id,
            canonicalUrl: item.canonicalUrl,
            retrievedAt: raw.retrievedAt,
            sourcePublishedAt: item.sourcePublishedAt
              ? new Date(item.sourcePublishedAt)
              : null,
            contentType: raw.contentType,
            httpStatus: raw.httpStatus,
            storageKey: put.storageKey,
            sha256: put.sha256,
            byteSize: put.byteSize,
            headersJson: raw.headers,
            parserVersion: adapter.parserVersion,
            // D5 — persist discovery context so a future replay can re-parse
            // these immutable bytes faithfully after a parser fix.
            discoveryMetaJson: item.meta ?? null,
          })
          .returning({ id: rawArtifacts.id });
        if (!artifact) throw new Error("failed to insert raw_artifacts row");

        stage = "parse";
        const parsed = await adapter.parse(raw, ctx);

        stage = "persist";
        for (const p of parsed) {
          // The SECOND record class routes here. Everything above this line —
          // discovery, fetch policy, immutable storage, the unchanged-artifact
          // short circuit — is record-type-agnostic and shared; this branch and
          // the table behind it are the entire cost of supporting bids.
          if (isSolicitation(p)) {
            runSchemaFingerprint ??= schemaFingerprint(p.rawFields);
            const outcome = await persistSolicitation({
              db,
              sourceId: source.id,
              sourceKey: adapter.key,
              rawArtifactId: artifact.id,
              retrievedAt: raw.retrievedAt,
              parsed: p,
              logger,
            });
            // Same counters as permits — a class that skips them is invisible
            // to every health check.
            if (outcome === "rejected") metrics.rejected++;
            else if (outcome === "duplicate") metrics.duplicate++;
            else metrics.parsed++;
            // Deliberately NOT counted in the D2 fill instrumentation: every
            // MONITORED_FILL_FIELD is a permit field (addressRaw, issueDate,
            // valuationUsd...) that a solicitation structurally lacks, so
            // including these records would drive each fill rate toward zero
            // and trip the required-field health check on a healthy source.
            continue;
          }
          const validation = NormalizedSourceRecordSchema.safeParse(p.record);
          if (!validation.success) {
            metrics.rejected++;
            logger.warn(
              { externalId: p.record?.externalId, issues: validation.error.issues },
              "record rejected by NormalizedSourceRecord schema",
            );
            continue;
          }
          const record = validation.data;
          if (record.sourceKey !== adapter.key) {
            metrics.rejected++;
            logger.warn(
              { externalId: record.externalId, recordSourceKey: record.sourceKey },
              "record rejected: sourceKey mismatch",
            );
            continue;
          }
          runSchemaFingerprint ??= schemaFingerprint(p.rawFields);
          // D2 — count field fill over every current record (incl. duplicates:
          // they represent what the source emits right now). Empty string and
          // empty array count as absent.
          fillTotal++;
          for (const f of MONITORED_FILL_FIELDS) {
            const v = (record as Record<string, unknown>)[f];
            const present =
              v !== null &&
              v !== undefined &&
              !(typeof v === "string" && v.trim() === "") &&
              !(Array.isArray(v) && v.length === 0);
            if (present) fillCounts[f] = (fillCounts[f] ?? 0) + 1;
          }
          const fingerprint = normalizedFingerprint(record);

          const [existing] = await db
            .select({
              id: sourceRecords.id,
              normalizedFingerprint: sourceRecords.normalizedFingerprint,
            })
            .from(sourceRecords)
            .where(
              and(
                eq(sourceRecords.sourceId, source.id),
                eq(sourceRecords.externalId, record.externalId),
              ),
            );

          if (existing && existing.normalizedFingerprint === fingerprint) {
            metrics.duplicate++;
            await db
              .update(sourceRecords)
              .set({ lastSeenAt: raw.retrievedAt })
              .where(eq(sourceRecords.id, existing.id));
            continue;
          }

          let recordId: string;
          if (existing) {
            await db
              .update(sourceRecords)
              .set({
                rawArtifactId: artifact.id,
                lastSeenAt: raw.retrievedAt,
                sourceUpdatedAt: record.sourceUpdatedAt
                  ? new Date(record.sourceUpdatedAt)
                  : null,
                rawFieldsJson: p.rawFields,
                normalizedJson: record,
                normalizedFingerprint: fingerprint,
              })
              .where(eq(sourceRecords.id, existing.id));
            recordId = existing.id;
          } else {
            const [inserted] = await db
              .insert(sourceRecords)
              .values({
                sourceId: source.id,
                rawArtifactId: artifact.id,
                externalId: record.externalId,
                recordType: record.recordType,
                firstSeenAt: raw.retrievedAt,
                lastSeenAt: raw.retrievedAt,
                sourceUpdatedAt: record.sourceUpdatedAt
                  ? new Date(record.sourceUpdatedAt)
                  : null,
                rawFieldsJson: p.rawFields,
                normalizedJson: record,
                normalizedFingerprint: fingerprint,
              })
              .returning({ id: sourceRecords.id });
            if (!inserted) throw new Error("failed to insert source_records row");
            recordId = inserted.id;
          }

          if (record.evidence.length > 0) {
            await db.insert(evidenceItems).values(
              record.evidence.map((e) => ({
                sourceRecordId: recordId,
                rawArtifactId: artifact.id,
                factPath: e.factPath,
                evidenceText: e.text,
                pageOrSection: e.pageOrSection,
                sourceUrl: record.sourceUrl,
                authorityGrade: grade,
                parserVersion: adapter.parserVersion,
              })),
            );
          }
          metrics.parsed++;
        }

        // D1 — parser self-reconciliation. Records are already persisted; a
        // violation does not drop them, it turns the source red so the
        // publication gate suppresses deliveries supported only by it (spec
        // §15) until a human confirms the parse. Runs AFTER persist so the
        // check is against exactly what was stored.
        if (adapter.checkInvariants) {
          const violations = await adapter.checkInvariants(raw, parsed, ctx);
          for (const v of violations) {
            invariantViolationDetails.push({ ...v, canonicalUrl: item.canonicalUrl });
            logger.warn(
              { check: v.check, observed: v.observed, expected: v.expected, url: item.canonicalUrl },
              "parser invariant violation",
            );
          }
        }
      } catch (err) {
        metrics.errors++;
        const entry: DeadLetterEntry = {
          idempotencyKey: item.idempotencyKey,
          canonicalUrl: item.canonicalUrl,
          stage,
          error: err instanceof Error ? err.message : String(err),
        };
        deadLetters.push(entry);
        logger.error(entry, "item failed");
      }
    }

    metrics.invariantViolations = invariantViolationDetails.length;
    const fieldFill: Record<string, number> = {};
    if (fillTotal > 0) {
      for (const f of MONITORED_FILL_FIELDS) fieldFill[f] = (fillCounts[f] ?? 0) / fillTotal;
    }
    const status = metrics.errors > 0 ? "completed_with_errors" : "succeeded";
    // THE most important write in this function, and the one that failed on
    // 2026-07-27: thurston_active_notices discovered, fetched and parsed its
    // record cleanly, then lost the connection on THIS statement — the fetch had
    // succeeded and the ledger recorded a failure. bellevue_permits_arcgis fared
    // worse: its terminal write never landed at all, leaving the row stuck at
    // `status='running'` with null metrics, which no health check can see.
    //
    // Idempotent by construction: an UPDATE of computed columns keyed by primary
    // key, so a replay writes the same values.
    await withConnectionRetry(
      () =>
        db
          .update(sourceRuns)
          .set({
            completedAt: new Date(),
            status,
            discoveredCount: metrics.discovered,
            fetchedCount: metrics.fetched,
            unchangedCount: metrics.unchanged,
            parsedCount: metrics.parsed,
            rejectedCount: metrics.rejected,
            duplicateCount: metrics.duplicate,
            errorCount: metrics.errors,
            schemaFingerprint: runSchemaFingerprint,
            metricsJson: { ...metrics, deadLetters, invariantViolationDetails },
            // Carry the previous checkpoint forward when the adapter didn't set a
            // new one, so an intermediate no-checkpoint run doesn't lose the mark.
            // Hold it when an item failed: advancing would move the discovery
            // window past a file that was never read. Re-reading the window is
            // idempotent, so the cost of holding is only repeated fetches.
            checkpointJson: checkpointToSave(metrics.errors, nextCheckpoint, previousCheckpoint),
          })
          .where(eq(sourceRuns.id, run.id)),
      {
        onRetry: (attempt, e) =>
          logger.warn(
            { attempt, sourceRunId: run.id, err: String(e) },
            "transient fault writing the terminal source_runs row — retrying",
          ),
      },
    );

    logger.info({ ...metrics, status }, "source run complete");
    return { sourceRunId: run.id, status, metrics, deadLetters };
  } catch (err) {
    metrics.errors++;
    await db
      .update(sourceRuns)
      .set({
        completedAt: new Date(),
        status: "failed",
        discoveredCount: metrics.discovered,
        fetchedCount: metrics.fetched,
        errorCount: metrics.errors,
        metricsJson: {
          ...metrics,
          deadLetters,
          fatal: err instanceof Error ? err.message : String(err),
        },
      })
      .where(eq(sourceRuns.id, run.id));
    logger.error({ err }, "source run failed");
    return { sourceRunId: run.id, status: "failed", metrics, deadLetters };
  }
}
