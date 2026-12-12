import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { planReferenceLookups } from "../lib/harness/reference-lookups";
import { planIdentifyFinalization } from "../lib/harness/identify-finalization";
import { createEmptyEvidenceBag, type ToolContext } from "../lib/harness/types";
import { lookupWikipediaTool, verifyINaturalistTool } from "../lib/harness/tools";
import { clearINaturalistCache, verifyWithINaturalist } from "../lib/inaturalist";
import { clearWikipediaCache } from "../lib/wikipedia";
import { json } from "./helpers/commons-fixtures";

function context(): ToolContext {
  return { profile: "identify", catalog: [], loadedSkills: new Map(), maxSkills: 4, evidence: createEmptyEvidenceBag(), fetchImpl: async () => { throw new Error("No network"); } };
}
describe("reference lookup scope and identity", () => {
  it("schedules independent Wiki and Commons calls using the exact breed while iNat uses its Latin species", () => {
    const result = planReferenceLookups([{ name: "verify_inaturalist", args: { query: "Canis familiaris", common_name: "法国斗牛犬",
      reference_query_en: "French Bulldog", key_visual_features: ["蝙蝠耳"], reason: "查分类" } }], context());
    const wiki = result.calls.find(call => call.name === "lookup_wikipedia");
    assert.equal(wiki?.args?.query_en, "French Bulldog");
    assert.deepEqual(result.target?.queries, ["French Bulldog", "法国斗牛犬"]);
    assert.deepEqual(result.target?.keyVisualFeatures, ["蝙蝠耳"]);
    assert.ok(!result.calls.some(call => call.name === "verify_inaturalist"));
  });
  it("does not infer a scientific name from a single English common-name word", () => {
    const result = planReferenceLookups([{ name: "lookup_wikipedia", args: { query_zh: "布偶猫", query_en: "Ragdoll", preferred_language: "en", reason: "查介绍" } }], context());
    assert.equal(result.target?.scientificName, "");
    assert.ok(!result.calls.some(call => call.name === "verify_inaturalist"));
    assert.deepEqual(result.calls.map(call => call.name), ["search_reference_images"]);
  });
  it("does not reverify a validated synonym just because a missing Wiki reference is being filled", () => {
    const ctx = context();
    ctx.evidence.inaturalist.push({ query: "Testus originalis", categoryHint: "plant", coordsUsed: false, durationMs: 1,
      result: { verified: true, cached: false, taxon_id: 7, matched_name: "Testus synonymus", rank: "species" } });
    const target = { scientific_name: "Testus synonymus", common_name: "同一测试植物", category: "plant" as const,
      evidence_reuse: { query: "Testus originalis", taxon_id: 7, reason: "照片候选与资料确认两种名称为同一对象。" } };
    const result = planReferenceLookups([{ name: "lookup_wikipedia", args: { query_zh: target.common_name, query_en: target.scientific_name, preferred_language: "zh", reason: "补摘要" } }], ctx, target);
    assert.ok(!result.calls.some(call => call.name === "verify_inaturalist"));
    assert.equal(result.target?.verifiedQuery, "Testus originalis");
    assert.equal(result.target?.reusedIdentityQuery, "Testus originalis");
  });
  it("still requires Wiki references for a common-name-only candidate, without an iNat fallback", () => {
    const result = planIdentifyFinalization(JSON.stringify({ status: "identified", identification: { category: "plant", scientific_name: "", common_name: "未知园艺品种", confidence: 0.9 } }), context());
    assert.deepEqual(result?.calls.map(call => call.name), ["lookup_wikipedia"]);
    assert.equal(result?.calls[0].args?.query_zh, "未知园艺品种");
  });
  it("does not inject identify companions into expert chat", () => {
    const ctx = context(); ctx.profile = "chat";
    assert.deepEqual(planReferenceLookups([{ name: "verify_inaturalist", args: { query: "Panthera uncia", reason: "查分类" } }], ctx), { calls: [] });
  });
});

describe("bounded reference-only summaries", () => {
  beforeEach(() => { clearINaturalistCache(); clearWikipediaCache(); });
  const taxon = (summary?: string | null) => ({ id: 7, name: "Panthera uncia", rank: "species", ancestors: [{ rank: "kingdom", name: "Animalia" }],
    conservation_status: { status: "VU" }, conservation_statuses: [], wikipedia_url: "https://en.wikipedia.org/wiki/Snow_leopard",
    ...(summary !== undefined ? { wikipedia_summary: summary } : {}), default_photo: { medium_url: "https://example.com/not-a-gallery-source.jpg" } });
  it("exposes iNat's real available summary as plain, length-bounded reference data", async () => {
    const ctx = context();
    ctx.fetchImpl = async () => json({ results: [taxon("<p>雪豹的介紹。</p>" + "一般资料".repeat(500))] });
    const result = await verifyINaturalistTool.execute({ query: "Panthera uncia", reason: "核验" }, ctx, new AbortController().signal);
    const output = result.response.output as { wikipedia_summary: string; summary_role: string };
    assert.ok(output.wikipedia_summary.startsWith("雪豹的介绍。"));
    assert.ok(output.wikipedia_summary.length <= 1600 && !output.wikipedia_summary.includes("<p>"));
    assert.match(output.summary_role, /可能为空或与 Wikipedia 同源/);
    assert.match(output.summary_role, /不是照片可见特征/);
  });
  it("never fabricates a missing iNat summary from its URL or default photo", async () => {
    const requested: string[] = [];
    const result = await verifyWithINaturalist("Panthera uncia", undefined, async input => {
      const url = String(input); requested.push(url); assert.ok(url.includes("api.inaturalist.org"));
      return json({ results: [taxon()] });
    });
    assert.equal(result.verified, true);
    if (result.verified) assert.equal(result.wikipedia_summary, undefined);
    assert.equal(requested.length, 2, "optional summary is requested with taxon details, never via a hidden Wiki query");
  });
  it("returns Wikipedia extract for prose reference while omitting image-source claims", async () => {
    const ctx = context();
    ctx.fetchImpl = async () => json({ title: "雪豹", extract: "<p>一般介紹。</p>" + "参考".repeat(1000),
      thumbnail: { source: "https://example.com/wiki-photo.jpg" }, content_urls: { desktop: { page: "https://zh.wikipedia.org/wiki/雪豹" } } });
    const result = await lookupWikipediaTool.execute({ query_zh: "雪豹", query_en: "Snow leopard", preferred_language: "zh", reason: "取介绍" }, ctx, new AbortController().signal);
    const output = result.response.output as { extract: string; summary_role: string; has_reference_image?: boolean };
    assert.ok(output.extract.startsWith("一般介绍。") && output.extract.length <= 1600);
    assert.match(output.summary_role, /不逐句照搬/); assert.match(output.summary_role, /照片可见事实/);
    assert.equal(output.has_reference_image, undefined);
  });
});
