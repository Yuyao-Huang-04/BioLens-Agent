import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canonicalVerifiedHybridName, isVerifiedHybridName, resolveModelIdentity, type IdentityTarget } from "../lib/harness/identity";
import { conservationNamesMatch, findMatchingInLoopInaturalist, findReusableInLoopConservation } from "../lib/harness/evidence";
import { planIdentifyFinalization } from "../lib/harness/identify-finalization";
import { IdentifyAnswerStream } from "../lib/harness/identify-answer-stream";
import { createEmptyEvidenceBag, type ToolContext } from "../lib/harness/types";
import type { INaturalistVerifyResult } from "../lib/inaturalist";
import { buildHarnessSystemInstruction, TOOL_PROFILES } from "../lib/harness/policy";

const original = "Testus originalis", synonym = "Testus synonymus";
function context(query = original, matched = query): ToolContext {
  const evidence = createEmptyEvidenceBag();
  evidence.inaturalist.push({ query, categoryHint: "plant", coordsUsed: false, durationMs: 1,
    result: { verified: true, cached: false, taxon_id: 7, rank: "species", matched_name: matched } });
  evidence.conservation.push({ scientificName: query, category: "plant", usedVerifiedInat: true, inatTaxonId: 7, durationMs: 1 });
  evidence.wikipedia.push({ plan: { query_zh: "测试对象", query_en: query, preferred_language: "zh" }, reason: "已有百科参考", preferWikipediaReference: false, durationMs: 1,
    result: { found: false, reason: "not_found", query, language: "zh", cached: false, attempts: [] } });
  return { profile: "identify", catalog: [], loadedSkills: new Map([["plant", { id: "plant", title: "植物" }]]),
    maxSkills: 4, evidence, fetchImpl: async () => { throw new Error("No network during identity validation"); } };
}
function target(query = original, scientific_name = synonym): IdentityTarget {
  return { category: "plant", common_name: "测试对象", scientific_name,
    evidence_reuse: { query, taxon_id: 7, reason: "已有资料说明两者为同一对象的不同名称，原照片候选没有改变。" } };
}
const report = (candidate: IdentityTarget) => JSON.stringify({ status: "identified", identification: { ...candidate, confidence: 0.95 } });

describe("model-directed same-subject evidence reuse", () => {
  it("teaches semantic identity decisions in identify without imposing its JSON protocol on chat", () => {
    const instruction = buildHarnessSystemInstruction([], TOOL_PROFILES.identify);
    assert.ok(instruction.includes("别名、中英文名、旧学名/同义学名"));
    assert.ok(instruction.includes("evidence_reuse="));
    assert.ok(!buildHarnessSystemInstruction([], TOOL_PROFILES.chat).includes("evidence_reuse"));
  });
  it("accepts a reasoned reference to the real query and makes name changes distinct from a species switch", () => {
    const ctx = context(original, synonym);
    const candidate = target();
    assert.equal(resolveModelIdentity(candidate, ctx.evidence)?.taxonId, 7);
    assert.deepEqual(planIdentifyFinalization(report(candidate), ctx)?.calls, []);
    const unconfirmed = context();
    assert.equal(resolveModelIdentity(candidate, unconfirmed.evidence), undefined);
    for (const changed of [candidate, { ...candidate, evidence_reuse: undefined }]) {
      assert.deepEqual(planIdentifyFinalization(report(changed), unconfirmed)?.calls.map(call => call.name), ["verify_inaturalist", "lookup_conservation"]);
    }
    assert.equal(findMatchingInLoopInaturalist(unconfirmed.evidence, synonym), undefined, "a string similarity alone is not confirmation");
  });

  it("requires a matching taxon and honors later conflicting or failed target lookups", () => {
    const ctx = context();
    const record = context(synonym).evidence.inaturalist[0];
    ctx.evidence.inaturalist.push(record);
    assert.equal(resolveModelIdentity(target(), ctx.evidence)?.taxonId, 7);
    ctx.evidence.inaturalist.push({ ...record, result: { verified: true, cached: false, matched_name: synonym, taxon_id: 8, rank: "species" } });
    assert.equal(resolveModelIdentity(target(), ctx.evidence), undefined);
    ctx.evidence.inaturalist.push({ ...record, result: { verified: false, reason: "not_found" } });
    assert.equal(resolveModelIdentity(target(), ctx.evidence), undefined);
  });

  it("rejects invented IDs/queries, missing reasons, failed references and cross-category reuse", () => {
    const ctx = context(original, synonym);
    for (const evidence_reuse of [{ query: original, taxon_id: 99, reason: "同一个" },
      { query: "Testus nonexistent", taxon_id: 7, reason: "同一个" }, { query: original, taxon_id: 7, reason: "" }]) {
      assert.equal(resolveModelIdentity({ ...target(), evidence_reuse }, ctx.evidence), undefined);
    }
    assert.equal(resolveModelIdentity({ ...target(), category: "animal" }, ctx.evidence), undefined);
    ctx.evidence.inaturalist[0].result = { verified: false, reason: "not_found" };
    assert.equal(resolveModelIdentity(target(), ctx.evidence), undefined);
  });

  it("uses the latest actual query result and never reuses a previous Taxon ID after it changed", () => {
    const ctx = context();
    const old = ctx.evidence.inaturalist[0];
    ctx.evidence.inaturalist.push({ ...old, result: { verified: true, cached: false, taxon_id: 8, matched_name: original, rank: "species" } });
    assert.equal(resolveModelIdentity(target(), ctx.evidence), undefined);
    assert.equal(findReusableInLoopConservation(ctx.evidence, original, "plant", ctx.evidence.inaturalist[1].result), undefined);
  });

  it("keeps a failed protection attempt truthful instead of retrying the same subject under its alias", () => {
    const ctx = context(original, synonym);
    ctx.evidence.conservation = [];
    ctx.evidence.conservationFailures = [{ scientificName: original, category: "plant", errorCode: "TOOL_TIMEOUT" }];
    assert.deepEqual(planIdentifyFinalization(report(target()), ctx)?.calls, []);
    assert.equal(ctx.evidence.conservation.length, 0, "a failed attempt is not promoted to a successful assessment");
  });

  it("rejects upgrading a generic species query to a cultivar while allowing model-judged naming variants of an already queried cultivar", () => {
    const base = "Testus alba", first = "Testus alba 'Alpha'", alias = "Testus alba 'Alias Alpha'";
    assert.equal(resolveModelIdentity(target(base, first), context(base).evidence), undefined);
    const ctx = context(first, base);
    const identity = resolveModelIdentity(target(first, alias), ctx.evidence);
    assert.ok(identity);
    const inat = ctx.evidence.inaturalist[0].result;
    assert.ok(inat.verified && inat.rank === "species", "reuse does not manufacture cultivar-level database evidence");
    assert.equal(findMatchingInLoopInaturalist(ctx.evidence, alias), undefined, "different cultivar text is not automatically merged");
  });

  it("holds the changed-name stream until the model finishes its identity reference, then releases live output", () => {
    const ctx = context(original, synonym), chunks: string[] = [];
    const gate = new IdentifyAnswerStream({ ctx, attemptedChecks: new Set(), canCompleteEvidence: () => true, emit: delta => chunks.push(delta) });
    const prefix = `{"status":"identified","identification":{"category":"plant","common_name":"测试对象","scientific_name":"${synonym}","confidence":0.95,`;
    gate.push(prefix);
    assert.equal(chunks.length, 0);
    gate.push(`"evidence_reuse":{"query":"${original}","taxon_id":7,"reason":"依据已有资料判断名称相同`);
    assert.equal(chunks.length, 0, "unfinished references cannot unlock the body");
    gate.push('"},"plant_profile":{"appearance":"正在生成正文');
    assert.ok(chunks.length > 0);
  });
});

describe("verified hybrid notation", () => {
  const verified: INaturalistVerifyResult = { verified: true, cached: false, taxon_id: 196743, rank: "hybrid", matched_name: "Lycoris × albiflora" };
  it("recognizes marker presence and spacing only with a confirmed hybrid, without moving markers or merging unrelated taxa", () => {
    for (const name of ["Lycoris albiflora", "Lycoris ×albiflora", "Lycoris × albiflora"]) {
      assert.ok(isVerifiedHybridName(name, verified));
      assert.equal(canonicalVerifiedHybridName(name, verified), verified.matched_name);
    }
    for (const name of ["×Lycoris albiflora", "Lycoris radiata", "Lycoris albiflora var. alba", "Lycoris albiflora 'Alpha'"]) {
      assert.equal(isVerifiedHybridName(name, verified), false);
    }
    assert.equal(isVerifiedHybridName("Lycoris albiflora", { verified: false, reason: "not_found" }), false);
    assert.equal(isVerifiedHybridName("Lycoris albiflora", { ...verified, rank: "species" }), false);
    assert.equal(conservationNamesMatch("Lycoris albiflora", "Lycoris × albiflora", "plant"), false, "local protection scopes remain distinct");
  });

  it("does not carry a non-hybrid protection listing across the marker even with the same reference ID", () => {
    const ctx = context("Lycoris albiflora");
    ctx.evidence.conservation[0].inatTaxonId = verified.taxon_id;
    assert.equal(findReusableInLoopConservation(ctx.evidence, verified.matched_name, "plant", verified), undefined);
    ctx.evidence.conservation[0].scientificName = verified.matched_name;
    assert.ok(findReusableInLoopConservation(ctx.evidence, "Lycoris albiflora", "plant", verified));
  });
});
