import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IdentifyResultView } from "../components/IdentifyResultView";
import { buildIdentifyPromptText } from "../lib/genai";
import { readSkill } from "../lib/skills";
import { exportFieldGuideMarkdown } from "../lib/field-guide-db";
import { normalizePlantProfile, plantProfileToMarkdown } from "../lib/plant-profile";
import { enforceSafetyAndConfidenceRules, safeParseIdentifyAnswer } from "../lib/safe-json";
import { AgentIdentifyResponseSchema, IdentificationSchema, PlantProfileSchema, type AgentIdentifyResponse, type FieldGuideEntry } from "../lib/schema";

function facts() {
  return IdentificationSchema.parse({
    category: "plant", common_name: "测试植物", scientific_name: "Example species", confidence: 0.9,
    taxonomy: { family: "示例科", genus: "示例属" },
    key_visual_features: ["白色小花向下垂落", "叶片呈披针形"],
    risk_notes: "",
    habitat_and_care: "结合当地环境调整光照与水分。",
  });
}

function rawProfile() {
  return {
    fragrance_featured: false,
    tags: [
      { label: "花期", value: "春季" }, { label: "原产地", value: "待核实" },
      { label: "花色", value: "白色" }, { label: "株型", value: "草本" },
    ],
    appearance: "白色小花轻轻垂落——青叶相衬，姿态清雅。",
    sections: [
      { title: "辨识要点", paragraph: "本图可见以下特征。", points: ["花朵向下垂落。"] },
      { title: "栽培与观赏", paragraph: "按实际生长环境调整养护。", points: ["留意基质排水。"] },
      { title: "生长与记录", paragraph: "", points: ["记录花叶变化。"] },
    ],
    notice_type: "none", fun_fact: "这是一条用于检验卡片展示的示例趣闻。",
  };
}

function response(profile = normalizePlantProfile(rawProfile(), facts())): AgentIdentifyResponse {
  return {
    status: "identified", clarification_questions: [], pipeline_trace: [],
    reply_markdown: plantProfileToMarkdown(profile), identification: { ...facts(), plant_profile: profile },
  };
}

function render(result: AgentIdentifyResponse) {
  return renderToStaticMarkup(createElement(IdentifyResultView, {
    result, isIdentifying: false, errorMessage: null, isSaved: false, hideReasoningTab: true,
    onSaveToGuide() {}, onExportMarkdown() {}, onStartFollowupCapture() {}, onRetryIdentify() {},
  }));
}

describe("plant report contract", () => {
  it("honors the model's broad-native-range exception through normalization and saved records", () => {
    const id = { ...facts(), origin_widespread: true };
    const raw = rawProfile();
    raw.tags = [{ label: "叶形", value: "羽状深裂" }, { label: "株型", value: "攀援藤本" },
      { label: "观赏部位", value: "叶片" }, { label: "繁殖特点", value: "可扦插" }];
    const profile = normalizePlantProfile(raw, id);
    assert.deepEqual(profile.tags, raw.tags);
    assert.equal(profile.tags.length, 4);
    const saved = AgentIdentifyResponseSchema.parse({ ...response(profile), identification: { ...id, plant_profile: profile } });
    assert.equal(saved.identification!.origin_widespread, true);
    assert.deepEqual(normalizePlantProfile(saved.identification!.plant_profile, saved.identification!).tags, profile.tags);
    assert.ok(!plantProfileToMarkdown(profile).includes("原产地："));
    const withOrigin = normalizePlantProfile({ ...raw, tags: [{ label: "原产地", value: "原生广布" }] }, id);
    assert.equal(withOrigin.tags.length, 4);
    assert.ok(!withOrigin.tags.some((tag) => tag.label === "原产地"));
    assert.ok(normalizePlantProfile(raw, { ...id, origin_widespread: false }).tags.some((tag) => tag.label === "原产地"));
  });
  it("keeps four distinct short tags, retains selected flowering data and origin, and removes retired labels", () => {
    const raw = rawProfile();
    raw.tags = [
      { label: "学名", value: "Example" }, { label: "花语", value: "幸福" },
      { label: "毒性提示", value: "有毒" }, { label: "香气浓度", value: "浓郁" },
      { label: "花期", value: "春季" }, { label: "花期", value: "夏季" },
      { label: "生长地", value: "待核实" },
    ];
    const profile = normalizePlantProfile(raw, facts());
    assert.equal(profile.tags.length, 4);
    assert.equal(new Set(profile.tags.map((tag) => tag.label)).size, 4);
    assert.deepEqual(profile.tags.slice(0, 2).map((tag) => tag.label), ["花期", "原产地"]);
    assert.equal(profile.tags[0].value, "春季");
    assert.ok(!profile.tags.some((tag) => /学名|毒性|香气/.test(tag.label)));
    assert.equal(profile.tags.find((tag) => tag.label === "花语")?.value, "幸福");
    assert.ok(PlantProfileSchema.safeParse(profile).success);
  });

  it("shows distinctive fragrance while keeping both mandatory tags when trimming extras", () => {
    const raw = rawProfile();
    raw.fragrance_featured = true;
    raw.tags.unshift({ label: "香气浓度", value: "清甜浓郁" });
    raw.tags.push({ label: "用途", value: "庭院观赏" });
    const profile = normalizePlantProfile(raw, facts());
    assert.deepEqual(profile.tags.map((tag) => tag.label), ["香气浓度", "花期", "原产地", "花色"]);
  });

  it("does not display empty fragrance, force a flowering tag or invent an origin", () => {
    const profile = normalizePlantProfile({ fragrance_featured: true, tags: [{ label: "香气浓度", value: "无香" }] }, facts());
    assert.equal(profile.fragrance_featured, false);
    assert.equal(profile.tags.length, 4);
    assert.equal(profile.tags.find((tag) => tag.label === "原产地")?.value, "待核实");
    assert.ok(!profile.tags.some((tag) => tag.label === "花期"));
    assert.match(profile.fun_fact, /待核实/);
    assert.ok(profile.sections.every((section) => section.points.length > 0));
  });

  it("preserves the model's four leaf-oriented tags without inserting flowering time", () => {
    const raw = rawProfile();
    raw.tags = [
      { label: "原产地", value: "待核实" }, { label: "观赏部位", value: "叶片" },
      { label: "叶形", value: "羽状深裂" }, { label: "株型", value: "攀援藤本" },
    ];
    const profile = normalizePlantProfile(raw, facts());
    assert.deepEqual(profile.tags, raw.tags);
    assert.ok(!profile.tags.some((tag) => tag.label === "花期"));
  });

  it("keeps complete tag wording beyond the soft length reference without truncation", () => {
    const raw = rawProfile();
    raw.tags[1].value = "一个需要完整保留的原产区域说明";
    const profile = normalizePlantProfile(raw, facts());
    assert.equal(profile.tags[1].value, raw.tags[1].value);
    assert.ok(Array.from(profile.tags[1].value).length > 8);
    assert.ok(PlantProfileSchema.safeParse(profile).success);
    assert.ok(render(response(profile)).includes(raw.tags[1].value));
    assert.ok(plantProfileToMarkdown(profile).includes(raw.tags[1].value));
  });

  it("allows the model to select a meaningful flower-language tag longer than eight characters", () => {
    const raw = rawProfile();
    raw.tags = [
      { label: "原产地", value: "待核实" }, { label: "花语", value: "纯洁、真挚与长久的思念" },
      { label: "花色", value: "白色" }, { label: "株型", value: "草本" },
    ];
    const profile = normalizePlantProfile(raw, facts());
    assert.equal(profile.tags.find((tag) => tag.label === "花语")?.value, "纯洁、真挚与长久的思念");
    assert.equal(profile.tags.length, 4);
    assert.ok(PlantProfileSchema.safeParse(profile).success);
  });

  it("still supplies four honest tags when no flowering tag or usable botanical facts were returned", () => {
    const id = facts();
    id.taxonomy = { family: "未知科", genus: "未知属" };
    id.key_visual_features = [];
    const profile = normalizePlantProfile(undefined, id);
    assert.equal(profile.tags.length, 4);
    assert.ok(!profile.tags.some((tag) => tag.label === "花期"));
    assert.ok(PlantProfileSchema.safeParse(profile).success);
  });

  it("normalizes the appearance into two parts separated by a single em dash", () => {
    for (const appearance of ["花色素净，叶片舒展。", "花色素净——叶片舒展——姿态轻盈", "花色素净"]) {
      const profile = normalizePlantProfile({ ...rawProfile(), appearance }, facts());
      assert.equal(profile.appearance.split("——").length, 2);
    }
  });

  it("keeps three parallel sections and leaves the last topic free for non-toxic plants", () => {
    const profile = normalizePlantProfile(rawProfile(), facts());
    assert.deepEqual(profile.sections.map((section) => section.title), ["辨识要点", "栽培与观赏", "生长与记录"]);
    assert.equal(profile.notice_type, "none");
    assert.equal(profile.sections[0].points.length, 1);
  });

  it("makes the last section a safety reminder for toxic plants even if the model missed it", () => {
    const id = facts();
    id.risk_notes = "误食存在中毒风险，请远离儿童与宠物。";
    const profile = normalizePlantProfile(rawProfile(), id);
    assert.equal(profile.notice_type, "safety");
    assert.equal(profile.sections[2].title, "安全提醒");
    assert.ok(`${profile.sections[2].paragraph} ${profile.sections[2].points.join(" ")}`.includes("中毒风险"));
  });

  it("uses a gentle notice for controlled use but never softens severe toxicity", () => {
    const raw = { ...rawProfile(), notice_type: "usage" };
    raw.sections[2] = { title: "温馨提示", paragraph: "用量与禁忌应以可靠资料和专业意见为准。", points: [] };
    const mild = normalizePlantProfile(raw, facts());
    assert.equal(mild.sections[2].title, "温馨提示");
    assert.ok(mild.sections[2].points.some((point) => point.includes("图像识别不能作为")));
    const id = facts();
    id.risk_notes = "误食可能致命。";
    const severe = normalizePlantProfile(raw, id);
    assert.equal(severe.sections[2].title, "安全提醒");
    assert.ok(`${severe.sections[2].paragraph} ${severe.sections[2].points.join(" ")}`.includes("误食可能致命。"));
  });

  it("preserves structured output through JSON parsing, safety guards, serialization and export", () => {
    const input = { ...response(), identification: { ...facts(), plant_profile: rawProfile(), geography_tags: {
      origin: { valuable: true, value: "示例原生区域" }, distribution: { valuable: false, value: "" },
    } } };
    const parsed = safeParseIdentifyAnswer(JSON.stringify(input));
    const guarded = enforceSafetyAndConfidenceRules(parsed.parsed);
    const result: AgentIdentifyResponse = { ...guarded, pipeline_trace: [] };
    assert.ok(AgentIdentifyResponseSchema.safeParse(result).success);
    assert.equal(result.identification?.plant_profile?.tags.length, 4);
    assert.match(result.reply_markdown, /### 小趣闻/);
    const entry: FieldGuideEntry = { id: "test", createdAt: "2026-12-03", updatedAt: "2026-12-03", thumbnails: [], favorite: false, chatHistory: [], result };
    const exported = exportFieldGuideMarkdown(entry);
    for (const value of ["原产地：示例原生区域", rawProfile().appearance, "### 生长与记录", rawProfile().fun_fact]) assert.ok(exported.includes(value));
  });

  it("does not create or retain a formal profile for uncertain or non-plant input", () => {
    for (const category of ["plant", "fungi"] as const) {
      const guarded = enforceSafetyAndConfidenceRules({ status: "needs_more_info", reply_markdown: "请补拍。", clarification_questions: [], identification: { ...facts(), category, confidence: 0.5 } });
      assert.equal(guarded.identification?.plant_profile, undefined);
    }

    const parsed = safeParseIdentifyAnswer(JSON.stringify({
      status: "identified",
      reply_markdown: "叶缘与花部特征暂不清楚，请补拍。",
      identification: {
        ...facts(),
        category: "plant",
        confidence: 0.62,
        risk_notes: "汁液可能刺激皮肤，避免直接接触。",
        plant_profile: rawProfile(),
      },
    }));
    const guardedLowConf = enforceSafetyAndConfidenceRules(parsed.parsed);
    assert.equal(guardedLowConf.status, "needs_more_info");
    assert.equal(guardedLowConf.identification?.plant_profile, undefined);
    assert.ok(guardedLowConf.reply_markdown.includes("叶缘与花部特征暂不清楚"));
    assert.ok(guardedLowConf.reply_markdown.includes("汁液可能刺激皮肤"));
    assert.ok(!guardedLowConf.reply_markdown.includes("### 小趣闻"));
  });

  it("renders the order, four tags, three sections and a separate fun-fact card without duplicate legacy blocks", () => {
    const result = response();
    result.identification!.verification = {
      source: "inaturalist", taxon_id: 123,
      reference_image_url: "https://example.com/reference.jpg",
      wikipedia_url: "https://en.wikipedia.org/wiki/Example",
    };
    const html = render(result);
    assert.match(html, /植物特点标签/);
    assert.equal((html.match(/class="flex min-w-0 items-start gap-2"/g) ?? []).length, 2);
    assert.equal((html.match(/items-baseline whitespace-nowrap rounded-full/g) ?? []).length, 4);
    assert.equal((html.match(/<section aria-label=/g) ?? []).length, 3);
    assert.equal((html.match(/<aside aria-label="植物小趣闻"/g) ?? []).length, 1);
    assert.ok(html.indexOf("原产地：") < html.indexOf(result.identification!.plant_profile!.appearance));
    assert.ok(html.indexOf(result.identification!.scientific_name) < html.indexOf('class="reference-photo-figure"'));
    assert.ok(html.indexOf('aria-label="植物特点标签"') < html.indexOf('class="reference-photo-figure"'));
    assert.ok(html.indexOf('class="reference-photo-figure"') < html.indexOf(result.identification!.plant_profile!.appearance));
    assert.ok(!html.includes("iNaturalist 档案"));
    assert.ok(!html.includes("Wikipedia 词条"));
    assert.ok(!html.includes('href="https://en.wikipedia.org/wiki/Example"'));
    assert.ok(html.indexOf(result.identification!.plant_profile!.appearance) < html.indexOf('aria-label="辨识要点"'));
    assert.ok(html.indexOf('aria-label="生长与记录"') < html.indexOf('aria-label="植物小趣闻"'));
    assert.ok(!html.includes("形态鉴别要点"));
    assert.ok(!html.includes("生境分布与观察建议"));
    assert.ok(!html.includes("常规安全"));
    assert.ok(!html.includes("辨识详情"));
    assert.ok(!html.includes("易混鉴别"));
  });

  it("continues to render stored legacy reports", () => {
    const result = response();
    delete result.identification!.plant_profile;
    result.reply_markdown = "历史记录正文。";
    const html = render(result);
    assert.match(html, /历史记录正文/);
    assert.match(html, /形态鉴别要点/);
    assert.ok(!html.includes('aria-label="植物小趣闻"'));
  });

  it("loads the plant article contract from its Skill instead of repeating it in the initial prompt", () => {
    const prompt = buildIdentifyPromptText({ imageCount: 1 });
    const skill = readSkill("plant").body;
    for (const field of ["plant_profile", "fragrance_featured", "geography_tags", "fun_fact"]) {
      assert.ok(!prompt.includes(field));
      assert.ok(skill.includes(field));
    }
    for (const phrase of ["香气浓度", "原产地", "安全提醒", "温馨提示"]) assert.ok(skill.includes(phrase));
    assert.ok(prompt.includes("必须先调用 read_skill"));
    assert.ok(prompt.length < 1500, "The shared identification prompt must stay compact");
  });

  it("renders frameless masthead top-flush with icon-only bookmark and plain-text confidence", () => {
    const html = renderToStaticMarkup(createElement(IdentifyResultView, {
      result: response(),
      isIdentifying: false,
      errorMessage: null,
      isSaved: false,
      hideReasoningTab: true,
      frameless: true,
      onSaveToGuide() {},
      onExportMarkdown() {},
      onStartFollowupCapture() {},
      onRetryIdentify() {},
    }));
    assert.match(html, /aria-label="识别置信度 90%"/);
    assert.match(html, /<span>置信度<\/span>/);
    assert.match(html, />90%<\/span>/);
    assert.ok(!/font-mono[^"]*">90%<\/span>/.test(html));
    assert.ok(!html.includes("<circle"));
    assert.match(html, /aria-label="收藏到自然图鉴"/);
    assert.ok(!html.includes(">收藏<"));
    assert.ok(!html.includes(">已收藏<"));
    assert.ok(!html.includes('<div class="pt-5">'));
  });
});
