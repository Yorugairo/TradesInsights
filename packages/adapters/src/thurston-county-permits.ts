import { loadHtml } from "@otn/documents";
import {
  FetchError,
  checkDateWindow,
  checkPattern,
  httpRequest,
  policyForRun,
  type DiscoveredArtifact,
  type InvariantViolation,
  type ParsedSourceRecord,
  type RawArtifact,
  type RunContext,
  type SourceAdapter,
} from "@otn/source-sdk";
import type { NormalizedSourceRecord } from "@otn/domain";
import { lotsFromText } from "./thurston-active-notices.js";

/**
 * Thurston County building + planning permits, from the county's public permit
 * portal (Accela Citizen Access, live since October 2026).
 *
 * WHAT IS PUBLIC. The portal home page lists "Past permit search" under
 * "Services available without registering for an account". The search list and
 * its own "Download results" CSV are served to an ordinary request. Record
 * DETAIL pages (CapDetail.aspx) sit behind a bot challenge, so they are never
 * requested: no contractor, applicant, valuation, parcel or scope is available
 * here, and every one of those fields stays null.
 *
 * TRANSPORT, measured 2026-12-27. The CSV is session state, not a URL:
 *   1. GET the search for one record type (sets the session cookies);
 *   2. POST that page back with the export button as __EVENTTARGET and
 *      "<gridId>|CAP" as __EVENTARGUMENT (a full postback; the AJAX form of the
 *      same request returns the portal's error page);
 *   3. GET Export2CSV.ashx, which returns the last search in the session.
 * All three must stay in order in one session, so requests never overlap.
 * With 10 results or fewer the portal offers no download, and the results table
 * itself is stored instead.
 *
 * SEARCH IS FULL-TEXT. "SUB" also returns decades of unrelated records, so a row
 * is kept only when its record number ENDS in the type searched for. Records
 * from before October 2026 use another number format and carry a folder number
 * instead of an address; they never match, by design.
 */

const PORTAL = "https://aca-prod.accela.com/THURSTONCO/";
const LANDING_URL = `${PORTAL}Default.aspx`;
const SEARCH_URL = `${PORTAL}Cap/GlobalSearchResults.aspx`;
const EXPORT_URL = `${PORTAL}Export2CSV.ashx?flag=1234`;

/** The portal cuts every export at this many rows, newest first. */
export const EXPORT_ROW_CAP = 1000;
/** A capped export is fine while it still reaches back at least this far. */
const CAP_LOOKBACK_DAYS = 90;
/** First day the new system issued record numbers. */
const SYSTEM_START = "2026-10-01";

type Kind = "building" | "planning" | "preapp";

/**
 * Record-type suffixes that describe construction or land development. Left out
 * on purpose: enforcement, licences, environmental health, critical-area and
 * habitat reviews, and signs.
 */
export const THURSTON_RECORD_TYPES: Record<string, Kind> = {
  "RES-NEW": "building",
  "RES-ADD": "building",
  "RES-ALT": "building",
  "RES-MISC": "building",
  "COM-NEW": "building",
  "COM-ALTADD": "building",
  "BLD-DEM": "building",
  "BLD-FIRE": "building",
  "BLD-MECH": "building",
  "BLD-PLUM": "building",
  PRESUB: "preapp",
  SITEPLAN: "planning",
  SPUSE: "planning",
  SUB: "planning",
};

const RECORD_NUMBER_RE = /^\d{2}-\d{6}-([A-Z]+(?:-[A-Z]+)*)$/;

/** Staff test entries left in the live system, by their exact project name. */
const TEST_ENTRY_RE = /^(test( (clone|record|permit))?|created in error)$/i;

export interface ThurstonPermitRow {
  date: string;
  recordNumber: string;
  recordType: string;
  module: string;
  shortNotes: string;
  projectName: string;
  status: string;
}

const CSV_HEADER = [
  "Date", "Record Number", "Record Type", "Module", "Short Notes", "Project Name", "Status",
];

/** Quoted CSV with embedded commas, doubled quotes and line breaks. */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (c !== "\r") cell += c;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x !== ""));
}

const clean = (s: string | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();

/** Parse the portal's CSV. Throws when the header is not the known one. */
export function parseThurstonCsv(text: string): ThurstonPermitRow[] {
  const [header, ...rows] = csvRows(text.replace(/^\uFEFF/, ""));
  const got = (header ?? []).map((h) => h.trim());
  if (CSV_HEADER.some((h, i) => got[i] !== h)) {
    throw new Error(`thurston permit export columns changed: ${JSON.stringify(got).slice(0, 200)}`);
  }
  return rows.map((r) => ({
    date: clean(r[0]),
    recordNumber: clean(r[1]),
    recordType: clean(r[2]),
    module: clean(r[3]),
    shortNotes: clean(r[4]),
    projectName: clean(r[5]),
    status: clean(r[6]),
  }));
}

const GRID_SELECTOR = "table[id$='_gdvPermitList']";

/** Parse the on-page results table (used when there are 10 results or fewer). */
export function parseThurstonGrid(html: string | Buffer): ThurstonPermitRow[] {
  const $ = loadHtml(html);
  const out: ThurstonPermitRow[] = [];
  for (const tr of $("tr").toArray()) {
    const text = (idSuffix: string) => clean($(tr).children("td").find(`[id$='_${idSuffix}']`).first().text());
    const recordNumber = text("lnkPermitNumber") || text("lblPermitNumber");
    if (!recordNumber) continue;
    out.push({
      date: text("lblUpdatedTime"),
      recordNumber,
      recordType: text("lblType"),
      module: text("lblModuleName"),
      shortNotes: text("lblDescription"),
      projectName: text("lblProjectName"),
      status: text("lblCapClass"),
    });
  }
  return out;
}

function usDateToIso(s: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  return m ? `${m[3]}-${m[1]}-${m[2]}` : null;
}

/**
 * Portal status → stage. `statusRaw` always keeps the county's wording.
 *
 * "Complete" is deliberately unknown: the county shows it on new-home permits
 * filed ten weeks earlier, so it cannot mean the house is finished. A closed
 * PLANNING case says nothing about whether the project went ahead, so that is
 * unknown too. A pre-submission meeting never moves a project past
 * preapplication, whatever the meeting's own status.
 */
export function thurstonStage(
  status: string,
  kind: Kind,
): NormalizedSourceRecord["normalizedStage"] {
  const s = status.toLowerCase().replace(/–/g, "-").trim();
  if (/^(cancel|denied|expired|void|withdrawn|closed - withdrawn)/.test(s)) return "withdrawn";
  if (kind === "preapp") return "preapplication";
  if (/^(in review|in progress|pending|additional info|awaiting|ready to issue|conditions prior|submitted|intake)/.test(s)) {
    return kind === "planning" ? "entitlement" : "permit_applied";
  }
  if (/^approved/.test(s)) return "approved";
  if (kind === "building") {
    if (/^issued$/.test(s)) return "permit_issued";
    if (/^(finaled|closed)$/.test(s)) return "complete";
  }
  return "unknown";
}

/**
 * "Project Name" holds the site address on building permits ("7606 Brown Road,
 * Olympia, WA 98512 :") and a project name on planning cases. Only text that
 * starts with a house number AND ends in a Washington ZIP is an address.
 */
export function splitProjectName(raw: string): { address: string | null; name: string | null } {
  const text = clean(raw).replace(/\s*:$/, "");
  if (!text) return { address: null, name: null };
  return /^\d.*\bWA\s+\d{5}(-\d{4})?$/i.test(text)
    ? { address: text, name: null }
    : { address: null, name: text };
}

const searchUrl = (query: string): string =>
  `${SEARCH_URL}?isNewQuery=yes&QueryText=${encodeURIComponent(query)}`;

function typeOf(item: DiscoveredArtifact): string {
  const t = (item.meta as { recordType?: string } | undefined)?.recordType;
  if (!t || !(t in THURSTON_RECORD_TYPES)) throw new Error(`unknown Thurston record type: ${t}`);
  return t;
}

const isCsv = (raw: RawArtifact): boolean => /csv/i.test(raw.contentType);

function rowsOf(raw: RawArtifact): ThurstonPermitRow[] {
  return isCsv(raw) ? parseThurstonCsv(raw.body.toString("utf8")) : parseThurstonGrid(raw.body);
}

export class ThurstonCountyPermitsAdapter implements SourceAdapter {
  readonly key = "thurston_county_permits";
  readonly parserVersion = "1.0.0";

  /** One artifact per record type, so one failing search never hides the rest. */
  async discover(_ctx: RunContext): Promise<DiscoveredArtifact[]> {
    return Object.keys(THURSTON_RECORD_TYPES).map((recordType) => ({
      idempotencyKey: `${this.key}:${recordType}`,
      canonicalUrl: searchUrl(recordType),
      parentUrl: LANDING_URL,
      expectedContentType: "text/csv",
      sourcePublishedAt: null,
      meta: { recordType },
    }));
  }

  async fetch(item: DiscoveredArtifact, ctx: RunContext): Promise<RawArtifact> {
    const recordType = typeOf(item);
    // The export is whatever the session searched last: strictly one at a time.
    const policy = policyForRun(ctx, { maxConcurrency: 1, minIntervalMs: 1_500, timeoutMs: 60_000 });
    const jar = new Map<string, string>();
    const request = async (
      url: string,
      post?: URLSearchParams,
    ) => {
      const res = await httpRequest(url, ctx, {
        policy,
        request: {
          method: post ? "POST" : "GET",
          ...(post ? { body: post.toString() } : {}),
          headers: {
            ...(jar.size > 0 ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
            ...(post ? { "content-type": "application/x-www-form-urlencoded" } : {}),
            referer: item.canonicalUrl,
          },
        },
      });
      for (const c of res.setCookie) {
        const pair = c.split(";")[0]!;
        const eq = pair.indexOf("=");
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
      }
      return res;
    };

    const page = await request(item.canonicalUrl);
    const html = page.body.toString("utf8");
    const $ = loadHtml(html);
    const grid = $(GRID_SELECTOR).first();
    if (grid.length === 0) {
      const why = $("[id$='_pnlNoResults']").length > 0 ? "returned no results" : "has no results table";
      throw new FetchError(`thurston permit search for ${recordType} ${why}`, "fatal", page.httpStatus);
    }
    const artifact = {
      discovered: item,
      httpStatus: page.httpStatus,
      retrievedAt: new Date(),
    };

    const gridId = /TriggleExport\((?:&#39;|')CAP(?:&#39;|'),(?:&#39;|')([^&']+)/.exec(html)?.[1];
    const target = /__doPostBack\((?:&#39;|')(ctl00\$[^&']*lb4btnExport)/.exec(html)?.[1];
    if (!gridId || !target) {
      // The page itself is ~600 KB of session state that differs on every
      // request; the results table inside it is the part that is source data.
      return {
        ...artifact,
        body: Buffer.from($.html(grid), "utf8"),
        contentType: "text/html; charset=utf-8",
        headers: page.headers,
      };
    }

    const form = new URLSearchParams();
    for (const el of $("form#aspnetForm input").toArray()) {
      const name = $(el).attr("name");
      const type = ($(el).attr("type") ?? "text").toLowerCase();
      if (!name || !["hidden", "text"].includes(type)) continue;
      form.append(name, $(el).attr("value") ?? "");
    }
    form.set("__EVENTTARGET", target);
    form.set("__EVENTARGUMENT", `${gridId}|CAP`);
    await request(`${SEARCH_URL}?QueryText=${encodeURIComponent(recordType)}`, form);
    const csv = await request(EXPORT_URL);

    // The session decides what the export contains, so prove it is OUR search:
    // the first record on the page must be in the file.
    const rows = parseThurstonCsv(csv.body.toString("utf8"));
    const firstOnPage = parseThurstonGrid($.html(grid))[0]?.recordNumber;
    if (!firstOnPage || !rows.some((r) => r.recordNumber === firstOnPage)) {
      throw new FetchError(
        `thurston permit export for ${recordType} does not match its search page`,
        "fatal",
        csv.httpStatus,
      );
    }
    return { ...artifact, body: csv.body, contentType: "text/csv; charset=utf-8", headers: csv.headers };
  }

  async parse(raw: RawArtifact, ctx: RunContext): Promise<ParsedSourceRecord[]> {
    const type = typeOf(raw.discovered);
    const kind = THURSTON_RECORD_TYPES[type]!;
    const section = isCsv(raw) ? "Permit search export" : "Permit search results";
    const out: ParsedSourceRecord[] = [];
    let testEntries = 0;

    for (const row of rowsOf(raw)) {
      if (RECORD_NUMBER_RE.exec(row.recordNumber)?.[1] !== type) continue;
      const { address, name } = splitProjectName(row.projectName);
      if (name && TEST_ENTRY_RE.test(name)) {
        testEntries++;
        continue;
      }
      const filed = usDateToIso(row.date);
      const stage = thurstonStage(row.status, kind);
      if (stage === "unknown" && row.status) {
        ctx.logger.info({ recordNumber: row.recordNumber, status: row.status }, "thurston: status has no stage");
      }
      const lots = kind === "building" ? null : lotsFromText(name);
      // Planning names sometimes quote the county's older folder number, the id
      // thurston_active_notices uses, which links the two sources.
      const fileNumbers = name?.match(/\b20\d{2}10\d{4}\b/g) ?? [];

      out.push({
        rawFields: { ...row, recordTypeCode: type, fileNumbers },
        record: {
          sourceKey: this.key,
          externalId: row.recordNumber,
          recordType: kind === "building" ? "building_permit" : "planning_application",
          title:
            `${row.recordNumber} – ` +
            (name ?? `${row.recordType}${address ? ` at ${address}` : ""}`),
          description: row.shortNotes || null,
          permittingJurisdiction: "Thurston County",
          county: "Thurston",
          // The address names a MAILING city. These are county permits, outside
          // city limits, so "Olympia" here must not read as the City of Olympia.
          city: null,
          addressRaw: address,
          parcelIds: [],
          geometry: null,
          applicationType: kind === "building" ? null : row.recordType,
          permitType: kind === "building" ? row.recordType : null,
          documentType: null,
          statusRaw: row.status || null,
          normalizedStage: stage,
          applicationDate: filed,
          issueDate: null,
          sourceUpdatedAt: null,
          valuationUsd: null,
          units: null,
          lots,
          squareFeet: null,
          organizations: [],
          // A person opening this lands on the record; we never fetch it.
          sourceUrl: searchUrl(row.recordNumber),
          evidence: [
            { factPath: "externalId", text: `Record Number: ${row.recordNumber}`, pageOrSection: section },
            ...(filed
              ? [{ factPath: "applicationDate", text: `Date: ${row.date}`, pageOrSection: section }]
              : []),
            ...(row.status
              ? [{ factPath: "normalizedStage", text: `Status: ${row.status}`, pageOrSection: section }]
              : []),
            ...(address
              ? [{ factPath: "addressRaw", text: `Project Name: ${row.projectName}`, pageOrSection: section }]
              : []),
            ...(lots !== null
              ? [{ factPath: "lots", text: `Project Name: ${row.projectName}`, pageOrSection: section }]
              : []),
          ],
        },
      });
    }
    if (testEntries > 0) ctx.logger.info({ type, testEntries }, "thurston: skipped staff test entries");
    if (out.length === 0) {
      throw new Error(`no ${type} permits parsed from the Thurston County search: number format changed?`);
    }
    return out;
  }

  async checkInvariants(
    raw: RawArtifact,
    parsed: ParsedSourceRecord[],
  ): Promise<InvariantViolation[]> {
    const tomorrow = new Date(raw.retrievedAt.getTime() + 86_400_000).toISOString().slice(0, 10);
    const out: (InvariantViolation | null)[] = [
      checkPattern(parsed, (p) => String(p.rawFields["date"]), {
        re: /^\d{2}\/\d{2}\/\d{4}$/,
        check: "thurston_date_shape",
      }),
      checkDateWindow(parsed, (p) => p.record.applicationDate, {
        minIso: SYSTEM_START,
        maxIso: tomorrow,
        check: "thurston_date_window",
      }),
    ];
    // Newest first and cut at the cap: harmless while the file still covers the
    // recent past, silent data loss once it does not.
    const rows = isCsv(raw) ? rowsOf(raw) : [];
    if (rows.length >= EXPORT_ROW_CAP) {
      const oldest = usDateToIso(rows.at(-1)!.date) ?? "";
      const cutoff = new Date(raw.retrievedAt.getTime() - CAP_LOOKBACK_DAYS * 86_400_000)
        .toISOString()
        .slice(0, 10);
      if (oldest > cutoff) {
        out.push({
          check: "thurston_export_cap",
          detail: `${typeOf(raw.discovered)}: export is cut at ${rows.length} rows and only reaches back to ${oldest}`,
          observed: oldest,
          expected: `<= ${cutoff}`,
        });
      }
    }
    return out.filter((v): v is InvariantViolation => v !== null);
  }
}
