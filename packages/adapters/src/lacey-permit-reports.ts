import { extractLinks, extractPdfTextItems, loadHtml, type PdfTextItem } from "@otn/documents";
import {
  checkNumericRange,
  httpFetchArtifact,
  httpGet,
  reconcileCount,
  reconcileSum,
  type DiscoveredArtifact,
  type InvariantViolation,
  type ParsedSourceRecord,
  type RawArtifact,
  type RunContext,
  type SourceAdapter,
} from "@otn/source-sdk";

export const LACEY_PERMIT_REPORTS_URL = "https://cityoflacey.org/permit%20reports/";

/** By three-letter prefix: the city switched to "Oct-2026-…" / "Nov-2026-…"
 * filenames in late 2026, and full-name matching skipped them silently. */
const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};
const MONTH_PREFIX_RE =
  /^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])/;

/**
 * "June-2026-Census-Report-New-Construction.pdf" → "2026-06".
 * Some filenames omit the year ("April-Monthly-Census-Report-…"); fall back to
 * the upload path "/uploads/sites/3/2026/05/" (upload month = report month+1,
 * so the report month is the filename month with the path year).
 */
export function censusMonthFromUrl(url: string): string | null {
  const name = decodeURIComponent(url.split("/").pop() ?? "").toLowerCase();
  if (!/census/.test(name)) return null;
  const month = MONTHS[MONTH_PREFIX_RE.exec(name)?.[1]?.slice(0, 3) ?? ""];
  if (!month) return null;
  const yearInName = /-(\d{4})-/.exec(name)?.[1];
  const yearInPath = /\/uploads\/sites\/\d+\/(\d{4})\//.exec(url)?.[1];
  const year = yearInName ?? yearInPath;
  if (!year) return null;
  return `${year}-${month}`;
}

/**
 * The report's own statement that a month had no permits ("No New Construction
 * for November 2026."), which prints instead of the table. Only this sentence
 * makes an empty report valid; an empty parse without it is a layout change.
 */
export function statesNoNewConstruction(pages: { items: PdfTextItem[] }[]): boolean {
  return pages.some((p) =>
    linesByY(p.items).some((l) =>
      /\bNo New Construction for [A-Z][a-z]+ \d{4}\b/.test(l.text.replace(/\s+/g, " ")),
    ),
  );
}

const ANCHOR_RE = /^BLDG\d{2}-\d{3,5}$/;

export interface LaceyCensusRow {
  permitNumber: string;
  permitType: string | null;
  permitSubtype: string | null;
  siteAddress: string | null;
  issuedDate: string | null;
  units: number | null;
  valuation: number | null;
}

function usDateToIso(s: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s.trim());
  return m ? `${m[3]}-${m[1]}-${m[2]}` : null;
}

type ColName =
  | "permitNumber" | "permitType" | "permitSubtype" | "siteAddress"
  | "issuedDate" | "units" | "valuation";

interface Columns {
  headerBottom: number;
  bounds: { name: ColName; from: number; to: number }[];
  hasInlineValuation: boolean;
}

/**
 * The census layout varies month to month: headers wrap differently and the
 * per-permit valuation is sometimes an inline column (May 2026), sometimes a
 * separate trailing page (June 2026). Columns are located from the header
 * band itself, never assumed.
 */
function findCensusColumns(items: PdfTextItem[]): Columns | null {
  const master = items.find((i) => i.text.startsWith("Permit Master"));
  if (!master) return null;
  const band = items.filter((i) => i.y >= master.y - 4 && i.y <= master.y + 22);

  // Cluster header fragments by x proximity, then classify each cluster.
  const clusters: { x: number; texts: string[] }[] = [];
  for (const i of band.sort((a, b) => a.x - b.x)) {
    const c = clusters.find((cl) => Math.abs(cl.x - i.x) < 40);
    if (c) c.texts.push(i.text);
    else clusters.push({ x: i.x, texts: [i.text] });
  }
  const named: { name: ColName; x: number }[] = [];
  for (const c of clusters) {
    const t = c.texts.join(" ").toLowerCase();
    if (t.includes("master")) named.push({ name: "permitNumber", x: c.x });
    else if (t.includes("subtype")) named.push({ name: "permitSubtype", x: c.x });
    else if (t.includes("permit type")) named.push({ name: "permitType", x: c.x });
    else if (t.includes("site address")) named.push({ name: "siteAddress", x: c.x });
    else if (t.includes("no_units")) named.push({ name: "units", x: c.x });
    else if (t.includes("valuation")) named.push({ name: "valuation", x: c.x });
    else if (t.includes("issued")) named.push({ name: "issuedDate", x: c.x });
  }
  const required: ColName[] = ["permitNumber", "permitType", "permitSubtype", "siteAddress", "issuedDate", "units"];
  if (!required.every((r) => named.some((n) => n.name === r))) return null;

  const sorted = named.sort((a, b) => a.x - b.x);
  const bounds = sorted.map((c, i) => ({
    name: c.name,
    from: i === 0 ? -Infinity : (sorted[i - 1]!.x + c.x) / 2,
    to: i === sorted.length - 1 ? Infinity : (c.x + sorted[i + 1]!.x) / 2,
  }));
  return {
    headerBottom: master.y + 22,
    bounds,
    hasInlineValuation: named.some((n) => n.name === "valuation"),
  };
}

function parseMoney(s: string): number | null {
  if (!/^\$?[\d,]+\.\d{2}$/.test(s.trim())) return null;
  const v = Number(s.replace(/[$,]/g, ""));
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * Parse the census report from positioned text. Type/subtype print only on
 * the first row of each group and carry forward. Footer totals are cut off at
 * the "Total Number of" line. When the valuation column is not inline, a
 * trailing "Permit Valuations Amt" page lists per-row valuations in the same
 * order plus a grand total; they pair by index — on a count mismatch every
 * valuation stays null (never guessed).
 */
/** Group positioned items into visual lines (rounded y), left-to-right. */
function linesByY(items: PdfTextItem[]): { y: number; text: string; items: PdfTextItem[] }[] {
  const byRow = new Map<number, PdfTextItem[]>();
  for (const it of items) {
    const key = Math.round(it.y);
    const row = byRow.get(key) ?? [];
    row.push(it);
    byRow.set(key, row);
  }
  return [...byRow.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([y, row]) => {
      const sorted = row.sort((a, b) => a.x - b.x);
      return { y, text: sorted.map((i) => i.text).join(" "), items: sorted };
    });
}

/** The visual row whose text matches `labelRe`, or null. */
function totalLine(pages: { items: PdfTextItem[] }[], labelRe: RegExp): PdfTextItem[] | null {
  for (const page of pages) {
    for (const line of linesByY(page.items)) {
      if (labelRe.test(line.text)) return line.items;
    }
  }
  return null;
}

/**
 * The report's own printed totals — read by plain label search, INDEPENDENT of
 * the positional column parser. Reconciling these against the parsed rows is
 * what catches a silent layout drift: the column geometry can move (changing
 * the parsed rows) while these printed footer lines stay exactly as readable.
 * Each returns null when its line is not found — an unread total is never a
 * violation. The label and its value sit on the same visual row (the rest of a
 * wrapped label continues on later rows), so we take the value off that row.
 */
export function printedPermitCount(pages: { items: PdfTextItem[] }[]): number | null {
  const items = totalLine(pages, /Total Number/i);
  if (!items) return null;
  const ints = items.map((i) => i.text.trim()).filter((t) => /^\d{1,4}$/.test(t));
  return ints.length > 0 ? Number(ints[ints.length - 1]) : null;
}

export function printedUnitTotal(pages: { items: PdfTextItem[] }[]): number | null {
  const items = totalLine(pages, /Total New Dwelling Units/i);
  if (!items) return null;
  const ints = items.map((i) => i.text.trim()).filter((t) => /^\d{1,6}$/.test(t));
  return ints.length > 0 ? Number(ints[ints.length - 1]) : null;
}

export function printedValuationTotal(pages: { items: PdfTextItem[] }[]): number | null {
  const items = totalLine(pages, /Total Valuation/i);
  if (!items) return null;
  const money = items.map((i) => i.text.trim()).find((t) => /^\$?[\d,]+\.\d{2}$/.test(t));
  return money ? Number(money.replace(/[$,]/g, "")) : null;
}

export function parseLaceyCensus(pages: { pageNumber: number; items: PdfTextItem[] }[]): {
  rows: LaceyCensusRow[];
  valuationMismatch: boolean;
} {
  const rows: LaceyCensusRow[] = [];
  let carryType: string | null = null;
  let carrySubtype: string | null = null;
  let sawInlineValuation = false;

  for (const page of pages) {
    const items = page.items;
    const cols = findCensusColumns(items);
    if (!cols) continue; // valuation-only page handled below
    if (cols.hasInlineValuation) sawInlineValuation = true;
    const colOf = (x: number) => cols.bounds.find((b) => x >= b.from && x < b.to)?.name ?? null;

    // Footer label wraps differently by month ("Total Number of" / "Total Number").
    const footer = items.find((i) => i.text.startsWith("Total Number"));
    const bodyBottom = footer ? footer.y - 4 : Infinity;
    const body = items.filter((i) => i.y > cols.headerBottom && i.y < bodyBottom);

    const anchors = body
      .filter((i) => colOf(i.x) === "permitNumber" && ANCHOR_RE.test(i.text.trim()))
      .sort((a, b) => a.y - b.y);

    anchors.forEach((anchor, ai) => {
      // A row owns everything from its anchor line down to just above the
      // next anchor — wrapped cells (subtype over three lines) always sit
      // below their anchor, never above the next one.
      const from = anchor.y - 4;
      const to = ai === anchors.length - 1 ? bodyBottom : anchors[ai + 1]!.y - 4;
      const block = body.filter((i) => i.y >= from && i.y < to && i !== anchor);
      const cell = (name: ColName): string[] =>
        block
          .filter((i) => colOf(i.x) === name)
          .sort((a, b) => a.y - b.y || a.x - b.x)
          .map((i) => i.text.trim())
          .filter(Boolean);

      const typeLines = cell("permitType");
      const subtypeLines = cell("permitSubtype");
      if (typeLines.length > 0) carryType = typeLines.join(" ");
      if (subtypeLines.length > 0) carrySubtype = subtypeLines.join(" ");

      // Units and inline valuation are adjacent numeric columns whose cell x
      // jitters across months — disambiguate by content, not position: units
      // are bare small integers, valuations match money format.
      const numericZone = block
        .filter((i) => {
          const col = colOf(i.x);
          return col === "units" || col === "valuation";
        })
        .sort((a, b) => a.y - b.y || a.x - b.x)
        .map((i) => i.text.trim());
      const unitsRaw = numericZone.find((t) => /^\d{1,4}$/.test(t));
      const units = unitsRaw ? Number(unitsRaw) : NaN;
      const valuationRaw = cols.hasInlineValuation
        ? numericZone.find((t) => /^\$?[\d,]+\.\d{2}$/.test(t))
        : undefined;

      rows.push({
        permitNumber: anchor.text.trim(),
        permitType: carryType,
        permitSubtype: carrySubtype,
        siteAddress: cell("siteAddress").join(", ").replace(/\s+/g, " ") || null,
        issuedDate: usDateToIso(cell("issuedDate")[0] ?? ""),
        units: Number.isFinite(units) && units > 0 ? units : null,
        valuation: valuationRaw ? parseMoney(valuationRaw) : null,
      });
    });
  }

  let valuationMismatch = false;
  if (!sawInlineValuation) {
    // Separate valuation page: "$1,234.56" items in row order; the
    // unprefixed grand total is excluded by the $ requirement.
    const valuations = pages
      .flatMap((p) =>
        p.items.some((i) => i.text === "Permit Valuations Amt") ? p.items : [],
      )
      .filter((i) => /^\$[\d,]+\.\d{2}$/.test(i.text.trim()))
      .sort((a, b) => a.y - b.y)
      .map((i) => Number(i.text.replace(/[$,]/g, "")));
    if (valuations.length === rows.length) {
      rows.forEach((r, i) => {
        const v = valuations[i]!;
        r.valuation = Number.isFinite(v) && v > 0 ? v : null;
      });
    } else if (valuations.length > 0) {
      valuationMismatch = true;
    }
  }
  return { rows, valuationMismatch };
}

/**
 * M4.5 — City of Lacey monthly census reports (spec §6.2 P1
 * `lacey_permit_reports`). Permit-level new-construction data (permit number,
 * subtype, address, issue date, dwelling units, valuation) that the Lacey
 * planning-project sources don't carry. Discovered from the official Permit
 * Reports page; monthly cadence; historical PDFs back to 2015 support
 * backfill.
 */
export class LaceyPermitReportsAdapter implements SourceAdapter {
  readonly key = "lacey_permit_reports";
  // 1.1.0 — a month the report itself states had no new construction is valid.
  readonly parserVersion = "1.1.0";

  private maxMonth = "";

  async discover(ctx: RunContext): Promise<DiscoveredArtifact[]> {
    const body = await httpGet(LACEY_PERMIT_REPORTS_URL, ctx);
    const $ = loadHtml(body);
    const links = extractLinks($, $("body"), LACEY_PERMIT_REPORTS_URL).filter((l) =>
      /\/wp-content\/uploads\/.*\.pdf(\?|$)/i.test(l.url),
    );

    const highWater = String(ctx.checkpoint?.["censusMonthHighWater"] ?? "");
    // Month strings compare lexicographically; refetch the last month so a
    // republished report is picked up (content hash dedupes unchanged files).
    const floor = ctx.backfill
      ? ctx.backfill.from.slice(0, 7)
      : highWater || new Date(Date.now() - 120 * 86_400_000).toISOString().slice(0, 7);
    const ceiling = ctx.backfill?.to.slice(0, 7) ?? "9999-12";

    const out: DiscoveredArtifact[] = [];
    const seen = new Set<string>();
    for (const l of links) {
      const month = censusMonthFromUrl(l.url);
      if (!month) {
        // Activity/summary PDFs carry counts, not records. A CENSUS report whose
        // month cannot be read is a skipped report, so say so.
        if (/census/i.test(l.url) && !ctx.backfill) {
          ctx.logger.warn({ url: l.url }, "census report filename has no readable month — skipped");
        }
        continue;
      }
      if (month > this.maxMonth) this.maxMonth = month;
      if (month < floor || month > ceiling) continue;
      if (seen.has(month)) continue;
      seen.add(month);
      out.push({
        idempotencyKey: `${this.key}:${month}`,
        canonicalUrl: l.url,
        parentUrl: LACEY_PERMIT_REPORTS_URL,
        expectedContentType: "application/pdf",
        sourcePublishedAt: `${month}-01`,
        meta: { reportMonth: month },
      });
    }
    if (this.maxMonth && !ctx.backfill) {
      ctx.setCheckpoint({ censusMonthHighWater: this.maxMonth });
    }
    return out;
  }

  async fetch(item: DiscoveredArtifact, ctx: RunContext): Promise<RawArtifact> {
    return httpFetchArtifact(item, ctx);
  }

  async parse(raw: RawArtifact, ctx: RunContext): Promise<ParsedSourceRecord[]> {
    const pages = await extractPdfTextItems(raw.body);
    const { rows, valuationMismatch } = parseLaceyCensus(pages);
    if (rows.length === 0 && statesNoNewConstruction(pages)) {
      ctx.logger.info({ url: raw.discovered.canonicalUrl }, "report states no new construction this month");
      return [];
    }
    if (rows.length === 0) {
      throw new Error(
        `no census rows parsed from ${raw.discovered.canonicalUrl} — layout changed?`,
      );
    }
    if (valuationMismatch) {
      ctx.logger.warn(
        { url: raw.discovered.canonicalUrl },
        "census valuation count mismatch — valuations left null",
      );
    }
    const reportMonth =
      (raw.discovered.meta as { reportMonth?: string } | undefined)?.reportMonth ?? null;

    return rows.map((row) => ({
      rawFields: { ...row, reportMonth },
      record: {
        sourceKey: this.key,
        externalId: row.permitNumber,
        recordType: "building_permit",
        title: `${row.permitNumber} – NEW CONSTRUCTION ${row.permitSubtype ?? ""}`.trim() +
          (row.siteAddress ? ` at ${row.siteAddress}` : ""),
        description: null,
        permittingJurisdiction: "City of Lacey",
        county: "Thurston",
        city: "Lacey",
        addressRaw: row.siteAddress,
        parcelIds: [],
        geometry: null,
        applicationType: null,
        permitType: [row.permitType, row.permitSubtype].filter(Boolean).join(" ") || null,
        documentType: "monthly_census_report",
        statusRaw: "issued",
        normalizedStage: "permit_issued",
        applicationDate: null,
        issueDate: row.issuedDate,
        sourceUpdatedAt: null,
        valuationUsd: row.valuation,
        units: row.units,
        lots: null,
        squareFeet: null,
        organizations: [],
        sourceUrl: raw.discovered.canonicalUrl,
        evidence: [
          {
            factPath: "externalId",
            text: row.permitNumber,
            pageOrSection: "Monthly Census Report (New Construction)",
          },
          ...(row.issuedDate
            ? [{ factPath: "issueDate", text: `Permit Issued: ${row.issuedDate}`, pageOrSection: "Permit Issued column" }]
            : []),
          ...(row.units !== null
            ? [{ factPath: "units", text: `NO_UNITS: ${row.units}`, pageOrSection: "NO_UNITS column" }]
            : []),
          ...(row.valuation !== null
            ? [{ factPath: "valuationUsd", text: `Permit Valuations Amt: ${row.valuation}`, pageOrSection: "Permit Valuations Amt page" }]
            : []),
          ...(row.siteAddress
            ? [{ factPath: "addressRaw", text: row.siteAddress, pageOrSection: "Permit Site Address column" }]
            : []),
        ],
      },
    }));
  }

  /**
   * D1 — reconcile the parse against the PDF's own printed totals and against
   * value-shape expectations. Independent of the positional column parser: the
   * printed permit count is read by text search, so a geometry drift that
   * changes the row count is caught. The units ceiling catches a units↔
   * valuation column swap (a money value in the units column is enormous).
   */
  async checkInvariants(raw: RawArtifact, parsed: ParsedSourceRecord[]): Promise<InvariantViolation[]> {
    const pages = await extractPdfTextItems(raw.body);
    const out: InvariantViolation[] = [];
    const unitSum = parsed.reduce((a, p) => a + (typeof p.record.units === "number" ? p.record.units : 0), 0);
    const valSum = parsed.reduce((a, p) => a + (typeof p.record.valuationUsd === "number" ? p.record.valuationUsd : 0), 0);

    // Three reconciliations against the report's own printed footer totals —
    // the exact manual-audit checks the fixtures make, now run every fetch.
    const violations = [
      reconcileCount("lacey_printed_permit_count", printedPermitCount(pages), parsed.length),
      reconcileSum("lacey_printed_unit_total", printedUnitTotal(pages), unitSum, 0),
      reconcileSum("lacey_printed_valuation_total", printedValuationTotal(pages), valSum, 0.01),
      // A units↔valuation column swap would land a money value ($15,519,768) in
      // the units column — far past any real dwelling-unit count.
      checkNumericRange(
        parsed,
        (p) => (typeof p.record.units === "number" ? p.record.units : null),
        { max: 2000, check: "lacey_units_shape" },
      ),
    ];
    for (const v of violations) if (v) out.push(v);
    return out;
  }
}
