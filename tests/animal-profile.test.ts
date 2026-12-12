import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IdentificationSchema, AgentIdentifyResponseSchema, type AgentIdentifyResponse } from "../lib/schema";
import { normalizeAnimalProfile } from "../lib/animal-profile";
import { animalTagsToMarkdown } from "../lib/animal-tags";
import { safeParseIdentifyAnswer, enforceSafetyAndConfidenceRules } from "../lib/safe-json";
import { exportFieldGuideMarkdown } from "../lib/field-guide-db";
import { IdentifyResultView } from "../components/IdentifyResultView";

const facts = () => IdentificationSchema.parse({ category: "animal", common_name: "示例动物", scientific_name: "Example species", confidence: 0.9,
  key_visual_features: ["颊侧有黑斑"], habitat_and_care: "在原地观察并记录活动环境。",
  risk_notes: "保持适当观察距离。" });
const raw = () => ({ sections: [
  { title: "形态观察", paragraph: "本图可见：", points: ["颊侧有黑斑。"] },
  { title: "独特的觅食方式", paragraph: "结合生态资料理解行为。", points: ["以该物种可靠生态资料为准。"] },
  { title: "观察与相处", paragraph: "", points: ["不干扰野外正常活动。"] },
], fun_fact: "这是一条供卡片展示的示例趣闻。" });

describe("animal structured article", () => {
  it("renders three parallel sections and a separate trivia card once, preserving model-chosen headings", () => {
    const parsed = safeParseIdentifyAnswer(JSON.stringify({ status: "identified", reply_markdown: "旧格式简介不再单独展示。", identification: {
      ...facts(), animal_appearance: "颊侧一点墨色——羽纹细密。", animal_profile: raw(),
    } }));
    const guarded = enforceSafetyAndConfidenceRules(parsed.parsed);
    const result: AgentIdentifyResponse = AgentIdentifyResponseSchema.parse({ ...guarded, pipeline_trace: [] });
    const id = result.identification!;
    const profile = id.animal_profile!;
    assert.deepEqual(profile.sections.map((s) => s.title), ["辨识要点", "独特的觅食方式", "观察与相处"]);
    assert.ok(profile.sections.every((s) => s.points.length > 0));
    assert.equal(animalTagsToMarkdown(result.reply_markdown, id.animal_tags!, id.animal_appearance, profile), result.reply_markdown);
    const html = renderToStaticMarkup(createElement(IdentifyResultView, { result, isIdentifying: false, errorMessage: null, isSaved: false,
      hideReasoningTab: true, onSaveToGuide() {}, onExportMarkdown() {}, onStartFollowupCapture() {}, onRetryIdentify() {} }));
    for (const title of ["辨识要点", "独特的觅食方式", "观察与相处", "小趣闻"]) assert.ok(html.includes(title));
    assert.equal((html.match(/<section /g) ?? []).length, 3);
    assert.ok(html.indexOf("观察与相处") < html.indexOf('aria-label="动物小趣闻"'));
    assert.equal(html.split(profile.fun_fact).length - 1, 1);
    assert.ok(!html.includes("旧格式简介") && !html.includes("形态鉴别要点") && !html.includes("生境分布与观察建议"));
    const exported = exportFieldGuideMarkdown({ id: "body", createdAt: "2026-12-04", updatedAt: "2026-12-04", thumbnails: [],
      favorite: false, chatHistory: [], result: AgentIdentifyResponseSchema.parse(JSON.parse(JSON.stringify(result))) });
    assert.equal(exported.split(profile.fun_fact).length - 1, 1);
    assert.ok(exported.includes("## 辨识要点") && exported.includes("## 观察与相处"));
  });
  it("turns paragraph-only sections into points, ignores a fourth section and honestly fills missing material", () => {
    const source = { sections: [{ title: "简介", paragraph: "仅有段落。", points: [] }, {}, {}, { title: "额外第四栏" }], fun_fact: "" };
    const profile = normalizeAnimalProfile(source, facts());
    assert.equal(profile.sections.length, 3);
    assert.equal(profile.sections[0].paragraph, "");
    assert.deepEqual(profile.sections[0].points, ["仅有段落。"]);
    assert.ok(profile.sections.every((s) => s.points.length));
    assert.match(profile.fun_fact, /未取得可核实/);
  });
  it("preserves the third heading while adding verified late protection and contact risk, without duplicates", () => {
    const id = facts();
    const beforeLookup = normalizeAnimalProfile(raw(), id);
    id.risk_notes = "此处为必须保留的具体接触风险。";
    id.verification.animal_conservation = { scientific_name: id.scientific_name, checked_at: "2026-12-04", protection: {
      level: "国家二级", source_url: "https://lhsr.sh.gov.cn/gjzdbhysdwml/", source_title: "国家名录", scope_note: "仅限野外种群",
    } };
    const profile = normalizeAnimalProfile(beforeLookup, id);
    assert.equal(profile.sections[2].title, "观察与相处");
    assert.ok(profile.sections[2].points.some((p) => p.includes("国家二级") && p.includes("仅限野外种群")));
    assert.ok(profile.sections[2].points.includes(id.risk_notes));
    assert.deepEqual(normalizeAnimalProfile(profile, id), profile);
  });
  it("keeps unfinished or other-category responses out of the finished animal article flow", () => {
    for (const [category, confidence] of [["animal", 0.4], ["insect", 0.9]] as const) {
      const parsed = safeParseIdentifyAnswer(JSON.stringify({ status: "identified", reply_markdown: "待核对。",
        identification: { ...facts(), category, confidence, animal_profile: raw() } }));
      assert.equal(enforceSafetyAndConfidenceRules(parsed.parsed).identification?.animal_profile, undefined);
    }
    assert.equal(IdentificationSchema.parse(facts()).animal_profile, undefined);
  });
});
