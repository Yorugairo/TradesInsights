/**
 * A report whose first parse failed must be read again once the parser is fixed.
 * On 2026-12-28 nine Lewis and two Centralia reports failed after their raw
 * artifact row was written; the next run would have called them "unchanged",
 * advanced past them, and reported success.
 */
import { afterAll, beforeEach, beforeAll, describe, expect, it } from "vitest";
import { desc, eq, sql } from "drizzle-orm";
import type pg from "pg";
import { FakeSourceAdapter } from "@otn/adapters";
import { sourceRecords, sourceRuns, type Db } from "@otn/db";
import {
  MemoryObjectStore,
  createLogger,
  replaySource,
  runSource,
  type DiscoveredArtifact,
  type ParsedSourceRecord,
  type RawArtifact,
  type RunContext,
} from "@otn/source-sdk";
import { FIXTURES_DIR } from "../src/jobs.js";
import { resetSource, testDb } from "./helpers.js";

const logger = createLogger({ app: "failed-parse-retry-test" });

class Adapter extends FakeSourceAdapter {
  constructor(private readonly broken: boolean) {
    super();
  }
  override async discover(ctx: RunContext): Promise<DiscoveredArtifact[]> {
    ctx.setCheckpoint({ highWater: this.broken ? "broken-run" : "fixed-run" });
    return super.discover(ctx);
  }
  override async parse(raw: RawArtifact, ctx: RunContext): Promise<ParsedSourceRecord[]> {
    if (this.broken) throw new Error("no permit rows parsed");
    return super.parse(raw, ctx);
  }
}

let db: Db;
let pool: pg.Pool;
let sourceId: string;
let objectStore: MemoryObjectStore;

const run = (broken: boolean) =>
  runSource({
    db,
    adapter: new Adapter(broken),
    objectStore,
    logger,
    fixturesDir: FIXTURES_DIR,
    userAgent: "OTNInsightsBot/0.1 (test)",
  });
const recordCount = async () =>
  (await db.select().from(sourceRecords).where(eq(sourceRecords.sourceId, sourceId))).length;
const savedCheckpoint = async () =>
  (
    await db
      .select({ cp: sourceRuns.checkpointJson })
      .from(sourceRuns)
      .where(eq(sourceRuns.sourceId, sourceId))
      .orderBy(desc(sourceRuns.startedAt))
      .limit(1)
  )[0]!.cp;

beforeAll(async () => {
  ({ db, pool } = await testDb());
});
beforeEach(async () => {
  sourceId = await resetSource(db, "fake_source");
  objectStore = new MemoryObjectStore();
});
afterAll(async () => {
  // Leave no checkpoint behind for the other fake_source suites.
  await db.execute(sql`UPDATE source_runs SET checkpoint_json = NULL WHERE source_id = ${sourceId}`);
  await pool.end();
});

describe("a report whose parse failed", () => {
  it("keeps failing visibly, then is read once the parser is fixed", async () => {
    await db.execute(sql`UPDATE source_runs SET checkpoint_json = NULL WHERE source_id = ${sourceId}`);
    const first = await run(true);
    expect(first.metrics.errors).toBe(2);
    expect(await savedCheckpoint()).toBeNull(); // not advanced past unread files

    const stillBroken = await run(true);
    expect(stillBroken.status).toBe("completed_with_errors");
    expect(stillBroken.metrics.unchanged).toBe(0);

    const fixed = await run(false);
    expect(fixed.status).toBe("succeeded");
    expect(fixed.metrics.parsed).toBe(3);
    expect(await recordCount()).toBe(3);
    expect(await savedCheckpoint()).toEqual({ highWater: "fixed-run" });

    const again = await run(false);
    expect(again.metrics.unchanged).toBe(2);
    expect(again.metrics.parsed).toBe(0);
  });

  it("is recovered by an only-unread replay, which leaves read files alone", async () => {
    await run(true);
    const opts = { db, adapter: new Adapter(false), objectStore, logger, onlyWithoutRecords: true };
    const replay = await replaySource(opts);
    expect(replay).toMatchObject({ artifactsReplayed: 2, recordsInserted: 3, errors: 0 });
    expect(await recordCount()).toBe(3);
    expect((await replaySource(opts)).artifactsReplayed).toBe(0);
  });
});
