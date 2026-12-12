import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FunctionCall } from "@google/genai";
import { planConservationCompanions } from "../lib/harness/conservation-companion";
import { conservationNamesMatch } from "../lib/harness/evidence";
import { createEmptyEvidenceBag, type ToolContext } from "../lib/harness/types";

const SCI = "Panthera uncia";
function ctx(query = SCI): ToolContext {
  const evidence = createEmptyEvidenceBag();
  evidence.inaturalist.push({ query, coordsUsed: false, durationMs: 1, result: { verified: true, cached: false, taxon_id: 74831, matched_name: SCI } });
  return { profile: "identify", loadedSkills: new Map([["animal", { id: "animal", title: "动物规范" }]]),
    catalog: [], maxSkills: 4, evidence, fetchImpl: async () => { throw new Error("planner must not perform network requests"); } };
}
function verify(query = SCI, category_hint?: string): FunctionCall {
  return { name: "verify_inaturalist", args: { query, reason: "核验分类。", ...(category_hint ? { category_hint } : {}) } };
}

describe("protection companion planning", () => {
  it("plans the local precheck before classification returns, using the same batch's validated Skill request", () => {
    const context = ctx("Ginkgo biloba");
    context.loadedSkills.clear();
    context.evidence.inaturalist = [];
    context.catalog = [{ id: "plant", title: "植物", description: "植物规范" }];
    const read = { name: "read_skill", args: { skill_id: "plant", reason: "读取植物规范。" } };
    const calls = planConservationCompanions([read, verify("Ginkgo biloba")], context, "before");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args?.category, "plant");
    assert.deepEqual(planConservationCompanions([read, verify("Ginkgo biloba")], context), []);
    context.catalog = [];
    assert.deepEqual(planConservationCompanions([read, verify("Ginkgo biloba")], context, "before"), []);
  });

  it("does not add an early companion alongside an explicit same-scope protection request", () => {
    const context = ctx(); context.evidence.inaturalist = [];
    const explicit = { name: "lookup_conservation", args: { scientific_name: SCI, category: "animal", reason: "核对保护。" } };
    assert.deepEqual(planConservationCompanions([verify(), explicit], context, "before"), []);
    assert.equal(planConservationCompanions([verify(), verify()], context, "before").length, 1);
  });

  it("plans an explicit insufficient-resolution assessment for a verified genus without inventing a species", () => {
    const context = ctx("Lavandula");
    context.loadedSkills = new Map([["plant", { id: "plant", title: "植物规范" }]]);
    context.evidence.inaturalist[0].result = { verified: true, cached: false, taxon_id: 61905, matched_name: "Lavandula", rank: "genus" };
    const calls = planConservationCompanions([verify("Lavandula", "plant")], context);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args?.scientific_name, "Lavandula");
    assert.equal(calls[0].args?.category, "plant");
  });

  it("records insufficient resolution for a declared Latin genus even when verification failed", () => {
    const context = ctx("Lavandula");
    context.evidence.inaturalist[0].result = { verified: false, reason: "not_found" };
    assert.equal(planConservationCompanions([verify("Lavandula", "plant")], context)[0].args?.scientific_name, "Lavandula");
  });
  it("rejects common-name verification calls even if legacy evidence had resolved one to a Latin name", () => {
    assert.deepEqual(planConservationCompanions([verify("雪豹")], ctx("雪豹")), []);
    assert.equal(planConservationCompanions([verify()], ctx())[0].args?.category, "animal");
  });

  it("does not duplicate an explicit same-species protection call or simultaneous duplicate verification calls", () => {
    const explicit = { name: "lookup_conservation", args: { scientific_name: SCI, category: "animal", reason: "已经请求保护核对。" } };
    const context = ctx();
    context.evidence.conservation.push({ scientificName: SCI, category: "animal", usedVerifiedInat: true, durationMs: 1 });
    assert.deepEqual(planConservationCompanions([verify(), explicit], context), []);
    assert.equal(planConservationCompanions([verify(), verify()], ctx()).length, 1);
  });

  it("fills protection when a later Skill resolves the category of an earlier verification", () => {
    const context = ctx();
    assert.equal(planConservationCompanions([{ name: "read_skill", args: { skill_id: "animal", reason: "补读规范。" } }], context).length, 1);
    context.loadedSkills.set("plant", { id: "plant", title: "植物" });
    context.evidence.inaturalist[0].categoryHint = "animal";
    assert.equal(planConservationCompanions([{ name: "read_skill" }], context)[0].args?.category, "animal");
  });

  it("handles author, cultivar, hybrid and infraspecific notation using the protection adapter's rules", () => {
    for (const query of ["Ginkgo biloba L.", "Monstera deliciosa 'Thai Constellation'", "Prunus × yedoensis", "Taxus chinensis var. mairei", "Taxus chinensis ssp. mairei"]) {
      const context = ctx(query);
      context.evidence.inaturalist[0].result = { verified: false, reason: "not_found" };
      assert.equal(planConservationCompanions([verify(query, "plant")], context)[0].args?.scientific_name, query);
    }
    assert.ok(conservationNamesMatch("Ginkgo biloba L.", "Ginkgo biloba", "plant"));
    assert.ok(conservationNamesMatch("Taxus chinensis ssp. mairei", "Taxus chinensis subsp. mairei", "plant"));
    assert.ok(!conservationNamesMatch("Taxus chinensis var. mairei", "Taxus chinensis", "plant"));
    assert.ok(!conservationNamesMatch("Canis lupus familiaris", "Canis lupus lupus", "animal"));
    assert.ok(!conservationNamesMatch("Canis lupus familiaris", "Canis lupus", "animal"));
  });

  it("refreshes an explicit protection result if the classification evidence only finished afterwards", () => {
    const context = ctx();
    context.evidence.conservation.push({ scientificName: SCI, category: "animal", usedVerifiedInat: false, durationMs: 1 });
    const explicit = { name: "lookup_conservation", args: { scientific_name: SCI, category: "animal", reason: "核对保护。" } };
    assert.equal(planConservationCompanions([verify(), explicit], context).length, 1);
  });

  it("does not reissue a failed same-scope protection query, and does not reuse that failure for another subspecies", () => {
    const context = ctx("Canis lupus familiaris");
    context.evidence.conservationFailures = [{ scientificName: "Canis lupus familiaris", category: "animal", errorCode: "TOOL_TIMEOUT" }];
    assert.deepEqual(planConservationCompanions([verify("Canis lupus familiaris")], context), []);
    context.evidence.inaturalist[0].query = "Canis lupus lupus";
    assert.equal(planConservationCompanions([verify("Canis lupus lupus")], context).length, 1);
  });

  it("reuses an already complete assessment instead of checking it again", () => {
    const context = ctx();
    context.evidence.conservation.push({ scientificName: SCI, category: "animal", usedVerifiedInat: true, durationMs: 1 });
    assert.deepEqual(planConservationCompanions([verify()], context), []);
  });

  it("does not guess a category when several domain Skills are loaded without an explicit hint", () => {
    const context = ctx();
    context.loadedSkills.set("plant", { id: "plant", title: "植物规范" });
    assert.deepEqual(planConservationCompanions([verify()], context), []);
    assert.equal(planConservationCompanions([verify(SCI, "animal")], context)[0].args?.category, "animal");
  });

  it("does not infer a Latin name from a failed common-name lookup or a refused verification call", () => {
    const context = ctx("雪豹");
    context.evidence.inaturalist[0].result = { verified: false, reason: "not_found" };
    assert.deepEqual(planConservationCompanions([verify("雪豹")], context), []);
    context.evidence.inaturalist = [];
    assert.deepEqual(planConservationCompanions([verify()], context), []);
  });

  it("does not expand chat requests, invalid parameters or an explicit other-category hint", () => {
    const context = ctx();
    context.profile = "chat";
    assert.deepEqual(planConservationCompanions([verify()], context), []);
    context.profile = "identify";
    assert.deepEqual(planConservationCompanions([verify(SCI, "other")], context), []);
    assert.deepEqual(planConservationCompanions([{ name: "verify_inaturalist", args: { query: SCI } }], context), []);
  });
});
