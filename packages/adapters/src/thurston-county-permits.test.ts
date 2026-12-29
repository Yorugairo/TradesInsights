import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NormalizedSourceRecordSchema } from "@otn/domain";
import type { RawArtifact } from "@otn/source-sdk";
import {
  EXPORT_ROW_CAP,
  THURSTON_RECORD_TYPES,
  ThurstonCountyPermitsAdapter,
  parseThurstonCsv,
  parseThurstonGrid,
  splitProjectName,
  thurstonStage,
} from "./thurston-county-permits.js";
import { FIXTURES_DIR, testContext } from "./test-utils.js";

const DIR = join(FIXTURES_DIR, "thurston_county_permits");
const read = (f: string) => readFile(join(DIR, f));
const adapter = new ThurstonCountyPermitsAdapter();

function raw(type: string, body: Buffer | string, contentType = "text/csv; charset=utf-8"): RawArtifact {
  return {
    discovered: {
      idempotencyKey: `t:${type}`,
      canonicalUrl: `https://example.test/${type}`,
      parentUrl: null,
      expectedContentType: "text/csv",
      sourcePublishedAt: null,
      meta: { recordType: type },
    },
    body: Buffer.from(body),
    contentType,
    httpStatus: 200,
    headers: {},
    retrievedAt: new Date("2026-12-27T12:00:00Z"),
  };
}

const HEADER = '"Date","Record Number","Record Type","Module","Short Notes","Project Name","Status"\r\n';

describe("thurston_county_permits parser", () => {
  it("new-home export: 83 rows, 4 staff test entries and 1 created in error skipped", async () => {
    const r = raw("RES-NEW", await read("RES-NEW.csv"));
    expect(parseThurstonCsv(r.body.toString())).toHaveLength(83);
    const parsed = await adapter.parse(r, testContext(adapter.key));
    expect(parsed).toHaveLength(78);
    for (const p of parsed) {
      const v = NormalizedSourceRecordSchema.safeParse(p.record);
      expect(v.success, JSON.stringify(v.success ? null : v.error.issues)).toBe(true);
    }
    expect(parsed[0]!.record).toMatchObject({
      externalId: "26-111212-RES-NEW",
      recordType: "building_permit",
      title:
        "26-111212-RES-NEW – Residential New Construction Permit at 8225 25th Avenue, Olympia, WA 98513",
      addressRaw: "8225 25th Avenue, Olympia, WA 98513",
      city: null,
      permittingJurisdiction: "Thurston County",
      permitType: "Residential New Construction Permit",
      statusRaw: "Pending",
      normalizedStage: "permit_applied",
      applicationDate: "2026-12-24",
      issueDate: null,
      valuationUsd: null,
      organizations: [],
    });
    expect(await adapter.checkInvariants(r, parsed)).toEqual([]);
  });

  it("a permit without an address keeps a null address", async () => {
    const parsed = await adapter.parse(raw("RES-NEW", await read("RES-NEW.csv")), testContext(adapter.key));
    const p = parsed.find((x) => x.record.externalId === "26-107698-RES-NEW")!;
    expect(p.record.addressRaw).toBeNull();
    expect(p.record.evidence.some((e) => e.factPath === "addressRaw")).toBe(false);
  });

  it("full-text noise: only records whose number ends in the searched type are kept", async () => {
    const parsed = await adapter.parse(raw("SUB", await read("SUB-first-60-rows.csv")), testContext(adapter.key));
    expect(parsed.length).toBeGreaterThan(5);
    expect(parsed.every((p) => /^\d{2}-\d{6}-SUB$/.test(p.record.externalId))).toBe(true);
    const plat = parsed.find((p) => p.record.externalId === "26-206700-SUB")!;
    expect(plat.record).toMatchObject({
      recordType: "planning_application",
      applicationType: "Subdivision Permit",
      permitType: null,
      normalizedStage: "entitlement",
    });
    // The county's older folder number links this case to its public notice.
    expect(plat.rawFields["fileNumbers"]).toEqual(["2017102729"]);
  });

  it("pre-submission meetings stay at preapplication and carry a stated lot count", async () => {
    const parsed = await adapter.parse(raw("PRESUB", await read("PRESUB-first-40-rows.csv")), testContext(adapter.key));
    const met = parsed.find((p) => p.record.externalId === "26-206169-PRESUB")!;
    expect(met.record.statusRaw).toBe("Meeting Held");
    expect(met.record.normalizedStage).toBe("preapplication");
    const lots = parsed.find((p) => p.record.externalId === "26-205774-PRESUB")!;
    expect(lots.record.lots).toBe(15);
    expect(lots.record.evidence.some((e) => e.factPath === "lots")).toBe(true);
  });

  it("reads the on-page results table when there is no export", async () => {
    const body = await read("BLD-DEM-results-table.html");
    expect(parseThurstonGrid(body)).toHaveLength(7);
    const parsed = await adapter.parse(raw("BLD-DEM", body, "text/html; charset=utf-8"), testContext(adapter.key));
    expect(parsed).toHaveLength(6); // "TEST record" skipped
    expect(parsed[0]!.record).toMatchObject({
      externalId: "26-111157-BLD-DEM",
      addressRaw: "4312 Meridian Road, Olympia, WA 98506",
      normalizedStage: "permit_issued",
      applicationDate: "2026-12-23",
    });
  });

  it("throws when the columns change or no record of the type is left", async () => {
    await expect(
      adapter.parse(raw("RES-NEW", '"Opened","Number"\r\n"x","y"\r\n'), testContext(adapter.key)),
    ).rejects.toThrow(/columns changed/);
    await expect(adapter.parse(raw("RES-NEW", HEADER), testContext(adapter.key))).rejects.toThrow(
      /number format changed/,
    );
  });

  it("CSV: commas, doubled quotes and line breaks inside a cell", () => {
    const [row] = parseThurstonCsv(
      `${HEADER}"12/01/2026","26-1-X","T","M","a ""b"",\nc","p, q","Issued",\r\n`,
    );
    expect(row).toMatchObject({ shortNotes: 'a "b", c', projectName: "p, q", status: "Issued" });
  });

  it("only a house number plus a Washington ZIP is an address", () => {
    expect(splitProjectName("10119 12 SR SW,  ROCHESTER, WA 98579 : ").address).toBe(
      "10119 12 SR SW, ROCHESTER, WA 98579",
    );
    expect(splitProjectName("11247 Morris Rd EFR")).toEqual({ address: null, name: "11247 Morris Rd EFR" });
    expect(splitProjectName(" : ")).toEqual({ address: null, name: null });
  });

  it("stage map never overstates", () => {
    expect(thurstonStage("Issued", "building")).toBe("permit_issued");
    expect(thurstonStage("Conditions Prior to Issuance", "building")).toBe("permit_applied");
    expect(thurstonStage("Closed - Withdrawn", "building")).toBe("withdrawn");
    expect(thurstonStage("Closed – Withdrawn", "planning")).toBe("withdrawn");
    expect(thurstonStage("Complete", "building")).toBe("unknown");
    expect(thurstonStage("Closed", "planning")).toBe("unknown");
    expect(thurstonStage("", "building")).toBe("unknown");
    expect(thurstonStage("Closed", "preapp")).toBe("preapplication");
  });

  it("flags a capped export only when it stops covering the recent past", async () => {
    const rows = (oldest: string) =>
      HEADER +
      Array.from({ length: EXPORT_ROW_CAP }, (_, i) =>
        `"${i === EXPORT_ROW_CAP - 1 ? oldest : "12/20/2026"}","26-${String(100000 + i)}-BLD-MECH","Mechanical Permit","Building",,"","Issued",`,
      ).join("\r\n");
    const run = async (oldest: string) => {
      const r = raw("BLD-MECH", rows(oldest));
      const parsed = await adapter.parse(r, testContext(adapter.key));
      return (await adapter.checkInvariants(r, parsed)).map((v) => v.check);
    };
    expect(await run("12/01/2026")).toEqual(["thurston_export_cap"]);
    expect(await run("09/01/2026")).not.toContain("thurston_export_cap");
  });
});

/** A stand-in portal: the export returns whatever the session searched last. */
describe("thurston_county_permits transport", () => {
  let server: Server | undefined;
  afterEach(() => {
    vi.unstubAllGlobals();
    server?.close();
  });

  async function portal(opts: { exportButton: boolean; csv: string; grid: string }) {
    const seen: { method: string; url: string; cookie: string; body: string }[] = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ method: req.method!, url: req.url!, cookie: req.headers.cookie ?? "", body });
        if (req.url!.includes("Export2CSV")) return void res.setHeader("content-type", "text/csv").end(opts.csv);
        res.setHeader("set-cookie", "ASP.NET_SessionId=abc; path=/; HttpOnly");
        const button = opts.exportButton
          ? `<a onclick="TriggleExport(&#39;CAP&#39;,&#39;grid_1&#39;,&#39;x&#39;)" href="javascript:__doPostBack(&#39;ctl00$P$lb4btnExport&#39;,&#39;&#39;)">Download</a>`
          : "";
        res.end(
          `<form id="aspnetForm"><input type="hidden" name="__VIEWSTATE" value="vs"/><input type="submit" name="Submit" value="go"/>${button}${opts.grid}</form>`,
        );
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      real(String(url).replace("https://aca-prod.accela.com", `http://127.0.0.1:${port}`), init),
    );
    return seen;
  }

  const item = async () => (await adapter.discover(testContext(adapter.key))).find(
    (i) => i.meta!["recordType"] === "BLD-DEM",
  )!;

  it("one artifact per record type", async () => {
    const items = await adapter.discover(testContext(adapter.key));
    expect(items).toHaveLength(Object.keys(THURSTON_RECORD_TYPES).length);
    expect(new Set(items.map((i) => i.canonicalUrl)).size).toBe(items.length);
  });

  it("search, postback, export: carries the session cookie and the grid argument", async () => {
    const grid = (await read("BLD-DEM-results-table.html")).toString();
    const csv = `${HEADER}"12/23/2026","26-111157-BLD-DEM","Demolition Permit","Building",,"","Issued",\r\n`;
    const seen = await portal({ exportButton: true, csv, grid });
    const res = await adapter.fetch(await item(), testContext(adapter.key));
    expect(res.body.toString()).toBe(csv);
    expect(res.contentType).toContain("csv");
    expect(seen.map((s) => s.method)).toEqual(["GET", "POST", "GET"]);
    expect(seen.slice(1).every((s) => s.cookie === "ASP.NET_SessionId=abc")).toBe(true);
    const form = new URLSearchParams(seen[1]!.body);
    expect(form.get("__EVENTARGUMENT")).toBe("grid_1|CAP");
    expect(form.get("__VIEWSTATE")).toBe("vs");
    expect(form.has("Submit")).toBe(false);
  });

  it("rejects an export that belongs to another search", async () => {
    const grid = (await read("BLD-DEM-results-table.html")).toString();
    await portal({ exportButton: true, csv: `${HEADER}"12/23/2026","26-1-OTHER","T","B",,"","Issued",\r\n`, grid });
    await expect(adapter.fetch(await item(), testContext(adapter.key))).rejects.toThrow(/does not match/);
  });

  it("stores only the results table when the portal offers no export", async () => {
    const grid = (await read("BLD-DEM-results-table.html")).toString();
    const seen = await portal({ exportButton: false, csv: "", grid });
    const res = await adapter.fetch(await item(), testContext(adapter.key));
    expect(seen).toHaveLength(1);
    expect(res.body.toString()).not.toContain("__VIEWSTATE");
    expect(await adapter.parse(res, testContext(adapter.key))).toHaveLength(6);
  });

  it("a page without a results table is an error, never an empty day", async () => {
    await portal({ exportButton: false, csv: "", grid: "<p>maintenance</p>" });
    await expect(adapter.fetch(await item(), testContext(adapter.key))).rejects.toThrow(/no results table/);
  });
});
