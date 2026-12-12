import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IdentificationSchema, AgentIdentifyResponseSchema, type AgentIdentifyResponse } from "../lib/schema";
import { normalizeInsectTags, normalizeInsectProfile, insectReportToMarkdown } from "../lib/insect-profile";
import { selectGeographyTag } from "../lib/geography-tags";
import { buildAnimalConservation } from "../lib/animal-conservation";
import { safeParseIdentifyAnswer, enforceSafetyAndConfidenceRules } from "../lib/safe-json";
import { exportFieldGuideMarkdown } from "../lib/field-guide-db";
import { IdentifyResultView } from "../components/IdentifyResultView";

function facts() { return IdentificationSchema.parse({ category: "insect", common_name: "示例昆虫", scientific_name: "Example species", confidence: 0.95,
  verification: { source: "unverified" }, key_visual_features: ["前翅有斑纹"], habitat_and_care: "原地观察并记录环境。",
  risk_notes: "" }); }
const extras = [{ label: "别名", value: "示例俗称" }, { label: "外观特点", value: "前翅斑纹" }, { label: "发育特点", value: "有幼虫期" }, { label: "生态特点", value: "示例生态事实" }];
const raw = () => ({ sections: [
  { title: "形态", paragraph: "图中可见：", points: ["前翅有斑纹。"] },
  { title: "独特的发育过程", paragraph: "", points: ["区分幼虫与成虫特征。"] },
  { title: "生态关系", paragraph: "一段说明。", points: ["记录可见的生境线索。"] },
], fun_fact: "这是一条用于验证卡片的示例趣闻。" });

describe("insect field-guide article", () => {
  it("roundtrips four tags, one-dash appearance, three columns and one trivia card without duplicate old modules or tag links", () => {
    const parsed = safeParseIdentifyAnswer(JSON.stringify({ status: "identified", reply_markdown: "旧独立简介。", identification: {
      ...facts(), insect_tags: extras, insect_appearance: "翅面点点纹彩，体态轻盈。", insect_profile: raw(),
      geography_tags: { origin: { valuable: false, value: "" }, distribution: { valuable: true, value: "示例分布区域" } },
    } }));
    const guarded = enforceSafetyAndConfidenceRules(parsed.parsed);
    const result: AgentIdentifyResponse = AgentIdentifyResponseSchema.parse(JSON.parse(JSON.stringify({ ...guarded, pipeline_trace: [] })));
    const id = result.identification!;
    assert.equal(id.insect_tags!.length, 4);
    assert.equal(id.insect_tags!.filter((t) => ["原产地", "分布"].includes(t.label)).length, 1);
    assert.equal(id.insect_tags![0].label, "分布");
    assert.equal(id.insect_appearance!.split("——").length, 2);
    assert.deepEqual(id.insect_profile!.sections.map((s) => s.title), ["辨识要点", "独特的发育过程", "生态关系"]);
    assert.ok(id.insect_profile!.sections.every((s) => s.points.length));
    assert.equal(id.insect_profile!.health_risk_section, undefined);
    assert.equal(insectReportToMarkdown(result.reply_markdown, id.insect_tags!, id.insect_appearance, id.insect_profile), result.reply_markdown);
    const html = renderToStaticMarkup(createElement(IdentifyResultView, { result, isIdentifying: false, errorMessage: null, isSaved: false,
      hideReasoningTab: true, onSaveToGuide() {}, onExportMarkdown() {}, onStartFollowupCapture() {}, onRetryIdentify() {} }));
    assert.ok(html.includes('aria-label="昆虫特点标签"'));
    assert.ok(html.includes('data-insect-profile="true"'));
    assert.equal((html.match(/<section /g) ?? []).length, 3);
    assert.ok(html.indexOf("独特的发育过程") < html.indexOf('aria-label="昆虫小趣闻"'));
    assert.equal(html.split(id.insect_profile!.fun_fact).length - 1, 1);
    assert.ok(!html.includes("旧独立简介") && !html.includes("形态鉴别要点") && !html.includes("生境分布与观察建议"));
    const exported = exportFieldGuideMarkdown({ id: "insect", createdAt: "2026-12-05", updatedAt: "2026-12-05", thumbnails: [], favorite: false, chatHistory: [], result });
    assert.equal(exported.split(id.insect_profile!.fun_fact).length - 1, 1);
    assert.ok(exported.includes("## 辨识要点"));
    assert.equal(id.animal_profile, undefined);
  });
  it("keeps the model's chosen health-risk column in either second or third position, preserving the other topic", () => {
    const id = facts();
    id.risk_notes = "存在蜇刺接触风险，请保持距离。";
    for (const position of [2, 3] as const) {
      const input = { ...raw(), health_risk_section: position };
      input.sections[position - 1] = { title: "与它相遇时", paragraph: "", points: [id.risk_notes] };
      const profile = normalizeInsectProfile(input, id);
      assert.equal(profile.health_risk_section, position);
      assert.equal(profile.sections[position - 1].title, "与它相遇时");
      assert.equal(profile.sections[position - 1].points.filter((p) => p === id.risk_notes).length, 1);
      assert.equal(profile.sections[position === 2 ? 2 : 1].title, position === 2 ? "生态关系" : "独特的发育过程");
      assert.deepEqual(normalizeInsectProfile(profile, id), profile);
    }
  });
  it("adds a missing health column from concrete venom, hairs, allergy or transmission notes without a species whitelist", () => {
    for (const summary of ["毒液可经毒牙造成伤害。", "毒毛接触可致皮炎。", "蜇刺可能引起严重过敏。", "存在病原传播风险。"]) {
      const id = facts();
      id.risk_notes = summary;
      const profile = normalizeInsectProfile(raw(), id);
      assert.equal(profile.health_risk_section, 3);
      assert.equal(profile.sections[2].title, "接触与健康");
      assert.ok(profile.sections[2].points.includes(summary));
    }
  });
  it("preserves an explicitly chosen health column for a concrete hazard outside the keyword fallback", () => {
    const id = facts();
    id.risk_notes = "接触其坚硬附肢可能造成机械损伤。";
    const input = raw();
    input.sections[1].title = "接触时的注意事项";
    const profile = normalizeInsectProfile({ ...input, health_risk_section: 2 }, id);
    assert.equal(profile.health_risk_section, 2);
    assert.equal(profile.sections[1].title, "接触时的注意事项");
    assert.ok(profile.sections[1].points.includes(id.risk_notes));
    assert.equal(profile.sections[2].title, "生态关系");
  });
  it("does not turn legal protection or a negated health risk into a mandatory health column", () => {
    const id = facts();
    id.risk_notes = "未见明确毒性风险，请勿擅自捕捉。";
    id.verification.insect_conservation = buildAnimalConservation("Teinopalpus aureus", { verified: false, reason: "not_found" });
    const profile = normalizeInsectProfile(raw(), id);
    assert.equal(profile.health_risk_section, undefined);
    assert.deepEqual(profile.sections.map((s) => s.title), ["辨识要点", "独特的发育过程", "生态关系"]);
  });
  it("uses geography and conservation selections in four tags, with distinct insect metadata and no made-up scientific or protection tags", () => {
    const id = facts();
    id.geography_tags = selectGeographyTag({ origin: { valuable: true, value: "原生区域" }, distribution: { valuable: true, value: "分布区域" } }, () => 0.99);
    id.verification.insect_conservation = buildAnimalConservation("Teinopalpus aureus", { verified: true, cached: false, taxon_id: 1, matched_name: "Teinopalpus aureus",
      iucn_global: { category: "EN", taxon_name: "Teinopalpus aureus", source_url: "https://www.iucnredlist.org/species/1/2" } }, () => 0.99);
    const tags = normalizeInsectTags([{ label: "保护级别", value: "地方重点" }, { label: "学名", value: "Fake species" }, ...extras], id);
    assert.equal(tags.length, 4);
    assert.deepEqual(tags[0], { label: "分布", value: "分布区域" });
    assert.deepEqual(tags[1], { label: "濒危等级", value: "濒危" });
    assert.deepEqual(normalizeInsectTags(tags, id), tags);
    assert.equal(id.verification.animal_conservation, undefined);
    assert.equal(buildAnimalConservation("Papilio thaiwanus", { verified: false, reason: "not_found" }).protection?.level, "三有动物");
    assert.equal(buildAnimalConservation("Cyriopagopus schmidti", { verified: false, reason: "not_found" }).protection?.level, "三有动物");
  });
  it("fills incomplete sections and keeps uncertain, degraded and other-category responses out of the completed insect flow", () => {
    const profile = normalizeInsectProfile({ sections: [{ paragraph: "只有段落。" }] }, facts());
    assert.equal(profile.sections.length, 3);
    assert.ok(profile.sections.every((s) => s.points.length));
    assert.equal(profile.sections[0].paragraph, "");
    for (const [category, confidence] of [["insect", 0.4], ["animal", 0.95], ["fungi", 0.95]] as const) {
      const parsed = safeParseIdentifyAnswer(JSON.stringify({ status: "identified", reply_markdown: "待核对。", identification: { ...facts(), category, confidence, insect_profile: raw(), insect_tags: extras, insect_appearance: "外形——描写" } }));
      const result = enforceSafetyAndConfidenceRules(parsed.parsed);
      assert.equal(result.identification?.insect_profile, undefined);
      assert.equal(result.identification?.insect_tags, undefined);
      assert.equal(result.identification?.insect_appearance, undefined);
    }
    const degraded = enforceSafetyAndConfidenceRules({ status: "identified", degraded: true, reply_markdown: "降级正文", clarification_questions: [], identification: facts() });
    assert.equal(degraded.identification?.insect_profile, undefined);
    assert.equal(degraded.reply_markdown, "降级正文");
  });
});
