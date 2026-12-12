import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import snapshot from "../lib/data/animal-protection.json";
import { animalScientificName, buildAnimalConservation, lookupAnimalProtection, precheckAnimalProtection } from "../lib/animal-conservation";
import { animalBodyMarkdown, animalTagsToMarkdown, normalizeAnimalTags, normalizeAnimalAppearance } from "../lib/animal-tags";
import { selectConservationTag } from "../lib/conservation-tags";
import { IdentificationSchema, AgentIdentifyResponseSchema, type AgentIdentifyResponse } from "../lib/schema";
import { enforceSafetyAndConfidenceRules, safeParseIdentifyAnswer } from "../lib/safe-json";
import { exportFieldGuideMarkdown } from "../lib/field-guide-db";
import { IdentifyResultView } from "../components/IdentifyResultView";
import type { INaturalistVerifyResult } from "../lib/inaturalist";

const unavailable: INaturalistVerifyResult = { verified: false, reason: "timeout_or_error" };
function facts(name = "Passer montanus") {
  return IdentificationSchema.parse({ category: "animal", common_name: "麻雀", scientific_name: name, confidence: 0.95,
    taxonomy: { family: "雀科（Passeridae）", genus: "麻雀属（Passer）" }, key_visual_features: ["颊部有黑斑"] });
}
const choices = [{ label: "原产地", value: "欧亚大陆" }, { label: "别名", value: "树麻雀" },
  { label: "文化象征", value: "寻常生活中的生机与烟火气" }, { label: "觅食特点", value: "种子与昆虫兼食" }];

describe("animal four-tag reports", () => {
  it("retains the broad-native-range exception and exports without an origin tag or duplicate tag headers", () => {
    const id: ReturnType<typeof facts> = { ...facts(), origin_widespread: true, verification: { source: "unverified" } };
    const candidates = [...choices.filter((tag) => tag.label !== "原产地"), { label: "形态特点", value: "颊侧黑斑" }];
    const tags = normalizeAnimalTags(candidates, id);
    assert.deepEqual(tags, candidates);
    const body = "## 观察说明\n\n正文。";
    const markdown = animalTagsToMarkdown(body, tags);
    assert.equal(animalBodyMarkdown(markdown), body);
    assert.equal(animalTagsToMarkdown(markdown, tags), markdown);
    const parsed = safeParseIdentifyAnswer(JSON.stringify({ status: "identified", reply_markdown: body,
      identification: { ...id, animal_tags: candidates } }));
    const result = enforceSafetyAndConfidenceRules(parsed.parsed);
    const saved = AgentIdentifyResponseSchema.parse({ ...result, pipeline_trace: [] });
    assert.equal(saved.identification!.origin_widespread, true);
    assert.deepEqual(normalizeAnimalTags(saved.identification!.animal_tags, saved.identification!), tags);
    assert.ok(!saved.reply_markdown.includes("原产地："));
    id.verification.animal_conservation = buildAnimalConservation(id.scientific_name, unavailable);
    const protectedTags = normalizeAnimalTags(candidates, id);
    assert.equal(protectedTags.length, 4);
    assert.deepEqual(protectedTags[0], { label: "保护级别", value: "三有动物" });
    assert.ok(!protectedTags.some((tag) => tag.label === "原产地"));
    assert.ok(normalizeAnimalTags(candidates, { ...id, origin_widespread: false }).some((tag) => tag.label === "原产地"));
  });
  it("keeps four unique tags, mandatory origin, optional model choices and complete longer wording", () => {
    const tags = normalizeAnimalTags([...choices, { label: "别名", value: "重复" }], facts());
    assert.deepEqual(tags, choices);
    const fallback = normalizeAnimalTags([{ label: "食性", value: "杂食" }], facts());
    assert.equal(fallback.length, 4);
    assert.deepEqual(fallback[0], { label: "原产地", value: "待核实" });
    assert.ok(!fallback.some((tag) => ["别名", "文化象征"].includes(tag.label)));
  });
  it("rejects fabricated protection, endangered and scientific-name tags including disguised labels", () => {
    const tags = normalizeAnimalTags([{ label: "保护级别", value: "国家一级" }, { label: "特别身份", value: "三有动物" },
      { label: "全球评级", value: "CR 极危" }, { label: "学名", value: "Passer montanus" }], facts());
    assert.equal(tags.length, 4);
    assert.ok(!tags.some((tag) => /保护|濒危|学名/.test(tag.label) || /三有|极危/.test(tag.value)));
  });
  it("gives the server-verified tag a slot and does not duplicate it when normalized again", () => {
    const id = facts();
    id.verification.animal_conservation = buildAnimalConservation(id.scientific_name, unavailable);
    const tags = normalizeAnimalTags(choices, id);
    assert.equal(tags.length, 4);
    assert.deepEqual(tags[1], { label: "保护级别", value: "三有动物" });
    assert.deepEqual(normalizeAnimalTags(tags, id), tags);
  });
  it("preserves animal body, saves/exports four tags once and renders them below the name", () => {
    const id = facts();
    id.verification.animal_conservation = buildAnimalConservation(id.scientific_name, unavailable);
    id.animal_tags = normalizeAnimalTags(choices, id);
    id.animal_appearance = normalizeAnimalAppearance("栗色羽冠映着浅颊——一点黑斑落在颊侧——羽纹细密。", id);
    assert.equal(id.animal_appearance.split("——").length, 2);
    const body = "## 观察说明\n\n原有动物正文保持不变。";
    const markdown = animalTagsToMarkdown(body, id.animal_tags, id.animal_appearance);
    assert.equal(animalBodyMarkdown(markdown, id.animal_appearance), body);
    assert.equal(animalTagsToMarkdown(markdown, id.animal_tags, id.animal_appearance), markdown);
    const result: AgentIdentifyResponse = { status: "identified", clarification_questions: [], pipeline_trace: [], identification: id, reply_markdown: markdown };
    const saved = AgentIdentifyResponseSchema.parse(JSON.parse(JSON.stringify(result)));
    const html = renderToStaticMarkup(createElement(IdentifyResultView, { result: saved, isIdentifying: false, errorMessage: null,
      isSaved: false, hideReasoningTab: true, onSaveToGuide() {}, onExportMarkdown() {}, onStartFollowupCapture() {}, onRetryIdentify() {} }));
    assert.ok(html.includes('aria-label="动物特点标签"'));
    assert.ok(html.indexOf("原产地：") < html.indexOf("原有动物正文"));
    assert.ok(html.indexOf("原产地：") < html.indexOf(id.animal_appearance));
    assert.ok(html.indexOf(id.animal_appearance) < html.indexOf("原有动物正文"));
    assert.equal(html.split(id.animal_appearance).length - 1, 1);
    // Tooltip attributes repeat the full tag; only the visible text must occur once.
    assert.equal((html.replace(/<[^>]+>/g, "").match(/三有动物/g) ?? []).length, 1);
    assert.ok(!html.includes(snapshot.sources.sanyou.url));
    assert.equal(saved.identification?.verification.animal_conservation?.protection?.source_url, snapshot.sources.sanyou.url);
    const exported = exportFieldGuideMarkdown({ id: "animal-test", createdAt: "2026-12-04", updatedAt: "2026-12-04", thumbnails: [],
      favorite: false, chatHistory: [], result: saved });
    assert.equal((exported.match(/原产地：/g) ?? []).length, 1);
    assert.ok(exported.includes(body));
    assert.equal(exported.split(id.animal_appearance).length - 1, 1);
  });
  it("parses new model tags but does not give a finished tag report to tentative/other categories", () => {
    for (const category of ["animal", "plant", "insect"] as const) {
      const parsed = safeParseIdentifyAnswer(JSON.stringify({ status: "identified", reply_markdown: "正文", identification: { ...facts(), category, animal_tags: choices, animal_appearance: "颊侧黑斑清晰，羽色温润。" } }));
      const result = enforceSafetyAndConfidenceRules(parsed.parsed);
      assert.equal(Boolean(result.identification?.animal_tags), category === "animal");
      assert.equal(Boolean(result.identification?.animal_appearance), category === "animal");
      if (category === "animal") assert.equal(result.identification!.animal_appearance!.split("——").length, 2);
    }
    const result = enforceSafetyAndConfidenceRules({ status: "identified", reply_markdown: "待确认", clarification_questions: [],
      identification: { ...facts(), confidence: 0.4, animal_tags: choices, animal_appearance: "待确认——特征不足。" } });
    assert.equal(result.status, "needs_more_info");
    assert.equal(result.identification?.animal_tags, undefined);
    assert.equal(result.identification?.animal_appearance, undefined);
  });
});

describe("source-backed animal conservation", () => {
  it("contains complete numbered three-value PDF rows, including line-wrapped names beyond the website's first 1000", () => {
    assert.equal(snapshot.sanyou.length, 1924);
    assert.equal(new Set(snapshot.sanyou.map((row) => row.name)).size, 1924);
    assert.ok(snapshot.sanyou.some((row) => row.name === "Onychostruthus taczanowskii"));
    assert.equal(lookupAnimalProtection("Naja kaouthia", unavailable)?.scope_note, "仅限野外种群");
  });
  it("matches national first/second level and the three-value list without relying on the model or iNaturalist availability", () => {
    assert.equal(lookupAnimalProtection("Ailuropoda melanoleuca", unavailable)?.level, "国家一级");
    assert.equal(lookupAnimalProtection("Vulpes vulpes", unavailable)?.level, "国家二级");
    assert.equal(lookupAnimalProtection("Passer montanus", unavailable)?.level, "三有动物");
    assert.equal(lookupAnimalProtection("Panthera leo", unavailable), undefined);
    assert.equal(lookupAnimalProtection("Sus scrofa", unavailable), undefined);
    assert.equal(lookupAnimalProtection("Panthera", unavailable), undefined);
  });
  it("preserves wild subspecies names while excluding domestic dogs/cats/horses from wild-species protection", () => {
    assert.equal(animalScientificName("Panthera tigris altaica (Temminck, 1844)"), "Panthera tigris altaica");
    assert.equal(lookupAnimalProtection("Panthera tigris altaica", unavailable)?.level, "国家一级");
    for (const name of ["Canis lupus familiaris", "Felis silvestris catus", "Equus ferus caballus"]) {
      assert.equal(lookupAnimalProtection(name, unavailable), undefined);
    }
  });
  it("uses explicit all-species groups only with a matching genus or verified ancestry", () => {
    assert.equal(lookupAnimalProtection("Cuora amboinensis", unavailable)?.level, "国家二级");
    const verified: INaturalistVerifyResult = { verified: true, cached: false, taxon_id: 1, matched_name: "Acropora millepora", taxon_names: ["Scleractinia"] };
    assert.equal(lookupAnimalProtection("Acropora millepora", verified)?.level, "国家二级");
    assert.equal(lookupAnimalProtection("Acropora millepora", { ...verified, matched_name: "Unrelated species" }), undefined);
  });
  it("reuses a local precheck and defers ancestry-only national matches until verified classification returns", () => {
    const name = "Acropora millepora";
    const initial = precheckAnimalProtection(name);
    assert.equal(lookupAnimalProtection(name, unavailable, initial), undefined);
    const verified: INaturalistVerifyResult = { verified: true, cached: false, taxon_id: 1, matched_name: name, taxon_names: ["Scleractinia"] };
    assert.equal(lookupAnimalProtection(name, verified, initial)?.level, "国家二级");
    assert.equal(lookupAnimalProtection(name, { ...verified, matched_name: "Unrelated species" }, initial), undefined);
    assert.equal(lookupAnimalProtection("Canis lupus familiaris", verified, initial), undefined, "a different candidate must not borrow the precheck");
  });
  it("uses only the six requested global IUCN levels and never borrows another species/subspecies assessment", () => {
    const verified: INaturalistVerifyResult = { verified: true, cached: false, taxon_id: 1, matched_name: "Panthera leo",
      iucn_global: { category: "VU", taxon_name: "Panthera leo", source_url: "https://www.iucnredlist.org/species/1/2" } };
    for (const category of ["EX", "EW", "CR", "EN", "VU", "NT"]) {
      assert.equal(buildAnimalConservation("Panthera leo", { ...verified, iucn_global: { ...verified.iucn_global!, category } }).selected_tag?.label, "濒危等级");
    }
    for (const category of ["LC", "DD", "NE"]) {
      assert.equal(buildAnimalConservation("Panthera leo", { ...verified, iucn_global: { ...verified.iucn_global!, category } }).selected_tag, undefined);
    }
    assert.equal(buildAnimalConservation("Panthera tigris altaica", { ...verified, iucn_global: { ...verified.iucn_global!, taxon_name: "Panthera tigris" } }).iucn, undefined);
  });
  it("selects exactly one class randomly when both match, retaining the saved choice", () => {
    const inat: INaturalistVerifyResult = { verified: true, cached: false, taxon_id: 1, matched_name: "Ailuropoda melanoleuca",
      iucn_global: { category: "VU", taxon_name: "Ailuropoda melanoleuca", source_url: "https://www.iucnredlist.org/species/1/2" } };
    const protection = buildAnimalConservation("Ailuropoda melanoleuca", inat, () => 0);
    const iucn = buildAnimalConservation("Ailuropoda melanoleuca", inat, () => 0.99);
    assert.equal(protection.selected_tag?.value, "国家一级");
    assert.equal(iucn.selected_tag?.value, "易危");
    assert.equal(selectConservationTag(iucn, () => { throw new Error("must not redraw"); }), iucn);
    assert.ok(iucn.protection && iucn.iucn);
  });
});
