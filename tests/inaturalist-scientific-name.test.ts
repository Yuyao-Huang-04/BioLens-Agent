import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyWithINaturalist } from "../lib/inaturalist";
import { IdentificationSchema } from "../lib/schema";
import { isINaturalistScientificName } from "../lib/scientific-name";
import { findMatchingInLoopInaturalist } from "../lib/harness/evidence";
import { planIdentifyFinalization } from "../lib/harness/identify-finalization";
import { TOOL_PROFILES } from "../lib/harness/policy";
import { reconcileIdentifyEvidence } from "../lib/harness/reconcile";
import { createBatchTrackingState, createDefaultToolRegistry } from "../lib/harness/tool-registry";
import { VerifyINaturalistArgsSchema, verifyINaturalistTool } from "../lib/harness/tools";
import { createEmptyEvidenceBag, type ToolContext } from "../lib/harness/types";

const invalidNames = ["雪豹", "红花石蒜（彼岸花）", "Lycoris radiata（彼岸花）", "French Bulldog", "Amanita sp.", "", "https://example.com", "Panthera\nuncia"];
function context(): ToolContext {
  return { profile: "identify", catalog: [], loadedSkills: new Map([["plant", { id: "plant", title: "植物" }]]),
    evidence: createEmptyEvidenceBag(), maxSkills: 4, fetchImpl: async () => { throw new Error("A rejected query must not perform network I/O"); } };
}

describe("iNaturalist scientific-name-only queries", () => {
  it("accepts Latin species, genus, hybrid, infraspecific, author and cultivar notation", () => {
    for (const name of ["Lycoris radiata", "Lavandula", "Felidae", "Canis lupus familiaris", "Ginkgo biloba L.",
      "Panthera tigris altaica (Temminck, 1844)", "Taxus chinensis var. mairei", "Taxus chinensis ssp. mairei",
      "Houpoëa officinalis", "Prunus × yedoensis", "× Fatshedera lizei", "Monstera deliciosa 'Thai Constellation'"]) {
      assert.ok(isINaturalistScientificName(name), name);
      assert.ok(VerifyINaturalistArgsSchema.safeParse({ query: name, reason: "核验学名。" }).success, name);
    }
    const declaration = JSON.stringify(verifyINaturalistTool.buildDeclaration([]));
    assert.ok(declaration.includes("必须使用当前候选的拉丁学名"));
    assert.ok(!declaration.includes("可用规范中文名"));
  });

  it("blocks Chinese names, mixed aliases and malformed names at both schema and network entry", async () => {
    let requests = 0;
    const fetchImpl: typeof fetch = async () => { requests++; throw new Error("Must not send a common name"); };
    for (const name of invalidNames) {
      assert.equal(isINaturalistScientificName(name), false, name);
      assert.equal(VerifyINaturalistArgsSchema.safeParse({ query: name, reason: "核验学名。" }).success, false, name);
      assert.deepEqual(await verifyWithINaturalist(name, undefined, fetchImpl), {
        verified: false, reason: name ? "invalid_scientific_name" : "empty_name",
      });
    }
    assert.equal(requests, 0);
  });

  it("rejects invalid native tool calls before spending quota in both identify and chat", async () => {
    for (const profile of [TOOL_PROFILES.identify, TOOL_PROFILES.chat]) {
      const tracking = createBatchTrackingState();
      const ctx = context(); ctx.profile = profile.name;
      const result = await createDefaultToolRegistry().executeBatch([{ name: "verify_inaturalist", args: { query: "红花石蒜（彼岸花）", reason: "核验分类。" } }], profile, ctx, tracking, 1);
      assert.equal(result.records[0].errorCode, "INVALID_TOOL_ARGS");
      assert.equal(tracking.toolCallCounts.get("verify_inaturalist"), undefined);
      assert.equal(ctx.evidence.inaturalist.length, 0);
    }
  });

  it("never uses a common name as a finalization fallback or reuses legacy Chinese-query evidence", () => {
    const ctx = context();
    for (const scientific_name of ["", "红花石蒜", "Lycoris radiata（彼岸花）"]) {
      const plan = planIdentifyFinalization(JSON.stringify({ status: "identified", identification: {
        category: "plant", scientific_name, common_name: "红花石蒜（彼岸花）", confidence: 0.95,
      } }), ctx);
      assert.deepEqual(plan?.calls.map(call => call.name), ["lookup_wikipedia"], "missing Latin names only prevent iNat/conservation queries; Wiki may use the common name");
    }
    ctx.evidence.inaturalist.push({ query: "红花石蒜", coordsUsed: false, durationMs: 1,
      result: { verified: true, cached: false, taxon_id: 1, matched_name: "Lycoris radiata" } });
    assert.equal(findMatchingInLoopInaturalist(ctx.evidence, "Lycoris radiata"), undefined);
  });

  it("skips iNaturalist reconciliation without a scientific name while retaining the other report stages", async () => {
    const requests: string[] = [];
    const result = await reconcileIdentifyEvidence({
      payload: { status: "identified", reply_markdown: "照片候选。", clarification_questions: [], identification: IdentificationSchema.parse({
        category: "plant", common_name: "红花石蒜（彼岸花）", scientific_name: "", confidence: 0.95,
      }) },
      evidence: createEmptyEvidenceBag(),
      fetchImpl: async input => {
        const url = String(input); requests.push(url);
        assert.ok(!url.includes("api.inaturalist.org"));
        return new Response(JSON.stringify({ query: { pages: [] } }), { headers: { "Content-Type": "application/json" } });
      },
    });
    assert.equal(result.payload.identification?.verification.source, "unverified");
    assert.ok(result.trace.some(step => step.step === "inaturalist_verify" && step.status === "skipped" && step.detail.includes("未使用中文名")));
    assert.ok(result.trace.some(step => step.step === "wikipedia_decide"));
    assert.ok(requests.every(url => !url.includes("api.inaturalist.org")));
  });
});
