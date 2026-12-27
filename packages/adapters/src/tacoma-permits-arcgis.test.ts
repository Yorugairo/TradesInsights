import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NormalizedSourceRecordSchema } from "@otn/domain";
import type { RawArtifact } from "@otn/source-sdk";
import { TacomaPermitsArcgisAdapter, tacomaStage } from "./tacoma-permits-arcgis.js";
import { FIXTURES_DIR, testContext } from "./test-utils.js";

function rawArtifact(body: Buffer | string): RawArtifact {
  return {
    discovered: {
      idempotencyKey: "test:tacoma",
      canonicalUrl: "https://services3.arcgis.com/x/query",
      parentUrl: null,
      expectedContentType: "application/json",
      sourcePublishedAt: null,
    },
    body: Buffer.isBuffer(body) ? body : Buffer.from(body),
    contentType: "application/json",
    httpStatus: 200,
    headers: {},
    retrievedAt: new Date("2026-07-17T00:00:00Z"),
  };
}

describe("tacoma_permits_arcgis (golden fixture — live window page of 2026-07-17)", () => {
  it("parses all features with valid normalized records", async () => {
    const adapter = new TacomaPermitsArcgisAdapter();
    const body = await readFile(join(FIXTURES_DIR, "tacoma_permits_arcgis/window-page-1.json"));
    const parsed = await adapter.parse(rawArtifact(body), testContext(adapter.key));

    expect(parsed.length).toBe(1000); // manual count comparison, fixture metadata
    for (const p of parsed) {
      const v = NormalizedSourceRecordSchema.safeParse(p.record);
      expect(v.success, JSON.stringify(v.success ? null : v.error.issues)).toBe(true);
      expect(p.record.county).toBe("Pierce");
      expect(p.record.permittingJurisdiction).toBe("City of Tacoma");
      expect(p.record.city).toBe("Tacoma");
    }
    // Applicant organizations carry explicit source text (confirmed roles).
    const withOrg = parsed.filter((p) => p.record.organizations.length > 0);
    expect(withOrg.length).toBeGreaterThan(500);
    for (const p of withOrg.slice(0, 20)) {
      expect(p.record.organizations[0]!.evidenceText).toContain("applicant_name");
    }
    // Accela portal deep links are unescaped into working citation URLs.
    const linked = parsed.find((p) => p.record.sourceUrl.includes("aca-prod.accela.com"))!;
    expect(linked.record.sourceUrl).not.toContain("&amp;");
  });

  it("maps the Accela workflow vocabulary to §9 stages by pattern bucket", async () => {
    const adapter = new TacomaPermitsArcgisAdapter();
    const body = await readFile(join(FIXTURES_DIR, "tacoma_permits_arcgis/window-page-1.json"));
    const parsed = await adapter.parse(rawArtifact(body), testContext(adapter.key));

    const byStatus = new Map<string, string>();
    for (const p of parsed) byStatus.set(p.record.statusRaw ?? "", p.record.normalizedStage);
    expect(byStatus.get("Permit Issued")).toBe("permit_issued");
    expect(byStatus.get("Finaled")).toBe("complete");
    expect(byStatus.get("Cancelled")).toBe("withdrawn");
    expect(byStatus.get("Plan Review in Process")).toBe("permit_applied");
    expect(byStatus.get("Awaiting Resubmittal")).toBe("permit_applied");

    // Planning types route to entitlement while under review.
    expect(tacomaStage("Plan Review in Process", "planning")).toBe("entitlement");
    expect(tacomaStage("Some Future Status", "permit")).toBe("unknown"); // never guessed

    // Pre-application cases pin to `preapplication` — their own workflow
    // (meeting held, decision issued) never advances the PROJECT stage.
    expect(tacomaStage("Decision Issued", "preapp")).toBe("preapplication");
    expect(tacomaStage("Finaled", "preapp")).toBe("preapplication");
    expect(tacomaStage("Plan Review in Process", "preapp")).toBe("preapplication");
    expect(tacomaStage("Cancelled", "preapp")).toBe("withdrawn"); // dead is still dead

    // 0 valuation / 0 housing_units are unknowns, never real zeros.
    const zeroVal = parsed.filter((p) => p.record.valuationUsd === 0);
    expect(zeroVal.length).toBe(0);
  });

  it("emits runner-rejectable records for malformed features", async () => {
    const adapter = new TacomaPermitsArcgisAdapter();
    const parsed = await adapter.parse(
      rawArtifact(JSON.stringify({ features: [{ attributes: { bad: true } }] })),
      testContext("tacoma_permits_arcgis"),
    );
    expect(parsed.length).toBe(1);
    expect(NormalizedSourceRecordSchema.safeParse(parsed[0]!.record).success).toBe(false);
  });
});

describe("tacoma_permits_arcgis WS4 — stable Accela record id", () => {
  it("promotes globalid_1 as an externalRef record id, never as a party key", async () => {
    const adapter = new TacomaPermitsArcgisAdapter();
    const body = await readFile(join(FIXTURES_DIR, "tacoma_permits_arcgis/window-page-1.json"));
    const parsed = await adapter.parse(rawArtifact(body), testContext(adapter.key));

    const ids = new Set<string>();
    let withId = 0;
    for (const p of parsed) {
      const id = (p.rawFields as { recordGlobalId: string | null }).recordGlobalId;
      // The per-record id is NEVER attached to the applicant as a party key.
      for (const o of p.record.organizations) {
        expect((o as { sourceEntityId?: string }).sourceEntityId).toBeUndefined();
      }
      if (!id) continue;
      withId += 1;
      expect(id).toMatch(/^tacoma_accela:\S+$/);
      expect(
        p.record.evidence.some((e) => e.factPath === "externalRef" && e.text.includes(id)),
      ).toBe(true);
      ids.add(id);
    }
    // Unique per record — confirms it is a record id, not a clustering key.
    expect(ids.size).toBe(withId);
    expect(withId).toBeGreaterThan(0);
  });
});

describe("tacoma_permits_arcgis — layer published from late 2026", () => {
  it("parses the new shape without pull_date or globalid_1", async () => {
    const adapter = new TacomaPermitsArcgisAdapter();
    const body = await readFile(
      join(FIXTURES_DIR, "tacoma_permits_arcgis/window-page-2026-12-layer.json"),
    );
    const parsed = await adapter.parse(rawArtifact(body), testContext(adapter.key));

    expect(parsed.map((p) => p.record.externalId).sort()).toEqual(["PLMBC26-0044", "RCON26-0097"]);
    for (const p of parsed) {
      expect(NormalizedSourceRecordSchema.safeParse(p.record).success).toBe(true);
      expect(p.record.sourceUpdatedAt).toBe(
        new Date(p.rawFields.application_status_date as number).toISOString(),
      );
      // GlobalID does not match the ids already stored, so it is not promoted.
      expect((p.rawFields as { recordGlobalId: string | null }).recordGlobalId).toBeNull();
      expect(p.record.evidence.some((e) => e.factPath === "externalRef")).toBe(false);
    }
  });
});
