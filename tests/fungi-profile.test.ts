import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AgentIdentifyResponseSchema,
  IdentificationSchema,
  type AgentIdentifyResponse,
} from "../lib/schema";
import {
  buildFungiConservation,
  fungiReportToMarkdown,
  normalizeFungiProfile,
  normalizeFungiTags,
} from "../lib/fungi-profile";
import { selectGeographyTag } from "../lib/geography-tags";
import {
  enforceSafetyAndConfidenceRules,
  safeParseIdentifyAnswer,
} from "../lib/safe-json";
import { exportFieldGuideMarkdown } from "../lib/field-guide-db";
import { IdentifyResultView } from "../components/IdentifyResultView";

function facts() {
  return IdentificationSchema.parse({
    category: "fungi",
    common_name: "毒蝇鹅膏",
    scientific_name: "Amanita muscaria",
    confidence: 0.94,
    verification: { source: "unverified" },
    key_visual_features: ["鲜红色菌盖具白色鳞片", "白色菌柄与膜质菌环"],
    habitat_and_care: "常见于夏秋松林与桦木林下。",
    risk_notes: "",
  });
}

const extras = [
  { label: "生态类型", value: "外生菌根真菌" },
  { label: "共生林木", value: "松杉与桦木林" },
  { label: "出菇季节", value: "夏秋雨后多见" },
  { label: "菌褶特点", value: "白色离生菌褶" },
];

const rawProfile = () => ({
  sections: [
    { title: "形态观察", paragraph: "结合本图与物种特征：", points: ["图中可见红盖白鳞。", "通常具白色离生菌褶与基部菌托。"] },
    { title: "共生与近似区分", paragraph: "", points: ["常与松树、桦木共生。", "雨后白鳞易脱落，需与橙盖鹅膏区分。"] },
    { title: "安全与辨毒提醒", paragraph: "", points: ["含有神经致幻毒素，误食可危及生命。", "避免儿童和宠物接触野生菌体。"] },
  ],
  fun_fact: "毒蝇鹅膏因鲜明红白配色成为童话里最常见的蘑菇原型。",
});

describe("fungi structured field-guide article (Scheme A)", () => {
  it("roundtrips four tags, one-dash appearance, three sections and one trivia card with mandatory safety disclaimer", () => {
    const parsed = safeParseIdentifyAnswer(
      JSON.stringify({
        status: "identified",
        reply_markdown: "旧独立简介。",
        identification: {
          ...facts(),
          fungi_tags: extras,
          fungi_appearance: "朱红伞盖缀满白鳞，细柄立于苔藓间。",
          fungi_profile: rawProfile(),
          geography_tags: {
            origin: { valuable: false, value: "" },
            distribution: { valuable: true, value: "北半球温带林区" },
          },
        },
      }),
    );
    const guarded = enforceSafetyAndConfidenceRules(parsed.parsed);
    const result: AgentIdentifyResponse = AgentIdentifyResponseSchema.parse(
      JSON.parse(JSON.stringify({ ...guarded, pipeline_trace: [] })),
    );
    const id = result.identification!;
    assert.equal(id.fungi_tags!.length, 4);
    assert.equal(id.fungi_tags![0].label, "分布");
    assert.equal(id.fungi_tags!.filter((t) => ["原产地", "分布"].includes(t.label)).length, 1);
    assert.equal(id.fungi_appearance!.split("——").length, 2);
    assert.deepEqual(
      id.fungi_profile!.sections.map((s) => s.title),
      ["辨识要点", "共生与近似区分", "安全与辨毒提醒"],
    );
    assert.ok(id.fungi_profile!.sections.every((s) => s.points.length > 0));
    assert.ok(
      id.fungi_profile!.sections[2].points.some((point) =>
        point.includes("无法作为可食用依据"),
      ),
    );
    assert.equal(
      fungiReportToMarkdown(
        result.reply_markdown,
        id.fungi_tags!,
        id.fungi_appearance,
        id.fungi_profile,
      ),
      result.reply_markdown,
    );
    assert.equal(
      result.reply_markdown.split("无法作为可食用依据").length - 1,
      1,
    );

    const html = renderToStaticMarkup(
      createElement(IdentifyResultView, {
        result,
        isIdentifying: false,
        errorMessage: null,
        isSaved: false,
        hideReasoningTab: true,
        onSaveToGuide() {},
        onExportMarkdown() {},
        onStartFollowupCapture() {},
        onRetryIdentify() {},
      }),
    );
    assert.ok(html.includes('aria-label="真菌特点标签"'));
    assert.ok(html.includes('data-fungi-profile="true"'));
    assert.equal((html.match(/<section /g) ?? []).length, 3);
    assert.ok(html.indexOf("安全与辨毒提醒") < html.indexOf('aria-label="真菌小趣闻"'));
    assert.equal(html.split(id.fungi_profile!.fun_fact).length - 1, 1);
    assert.ok(
      !html.includes("旧独立简介") &&
        !html.includes("形态鉴别要点") &&
        !html.includes("生境分布与观察建议"),
    );

    const exported = exportFieldGuideMarkdown({
      id: "fungi-1",
      createdAt: "2026-12-06",
      updatedAt: "2026-12-06",
      thumbnails: [],
      favorite: false,
      chatHistory: [],
      result,
    });
    assert.equal(exported.split(id.fungi_profile!.fun_fact).length - 1, 1);
    assert.ok(exported.includes("## 辨识要点"));
    assert.ok(exported.includes("## 安全与辨毒提醒"));
  });

  it("rejects edibility, toxicity, scientific-name and forged conservation tags while keeping server-verified conservation", () => {
    const id = facts();
    id.geography_tags = selectGeographyTag(
      {
        origin: { valuable: true, value: "原生区" },
        distribution: { valuable: true, value: "分布区" },
      },
      () => 0.99,
    );
    id.verification.fungi_conservation = buildFungiConservation(
      "Tricholoma matsutake",
      {
        status: "found",
        protection: {
          level: "国家二级",
          source_url: "https://www.plantplus.cn/bhzw/info/1",
          source_title: "国家重点保护野生植物名录（2021版，中科院植物所平台）",
        },
      },
      {
        verified: true,
        cached: false,
        taxon_id: 123,
        matched_name: "Tricholoma matsutake",
        iucn_global: {
          category: "VU",
          taxon_name: "Tricholoma matsutake",
          source_url: "https://www.iucnredlist.org/species/1/2",
        },
      },
      () => 0.1,
    );

    const tags = normalizeFungiTags(
      [
        { label: "可食性", value: "可食用" },
        { label: "毒性", value: "剧毒" },
        { label: "特点", value: "无毒可食" },
        { label: "性质", value: "剧毒蘑菇" },
        { label: "安全等级", value: "高危" },
        { label: "保护级别", value: "国家一级" },
        { label: "学名", value: "Amanita muscaria" },
        ...extras,
      ],
      id,
    );
    assert.equal(tags.length, 4);
    assert.deepEqual(tags[0], { label: "分布", value: "分布区" });
    assert.deepEqual(tags[1], { label: "保护级别", value: "国家二级" });
    assert.ok(
      tags.every(
        (tag) =>
          !/可食|食用|毒|安全|学名/.test(tag.label) &&
          !/可食|剧毒|无毒/.test(tag.value),
      ),
    );
    assert.deepEqual(normalizeFungiTags(tags, id), tags);
  });

  it("enforces a safety-focused heading on section 3 and injects protection notes without duplication", () => {
    const id = facts();
    id.risk_notes = "照片识别无法作为可食用依据，严禁采摘食用。";
    id.verification.fungi_conservation = buildFungiConservation(
      "Tricholoma matsutake",
      {
        status: "found",
        protection: {
          level: "国家二级",
          source_url: "https://www.plantplus.cn/bhzw/info/1",
          source_title: "国家重点保护野生植物名录（2021版，中科院植物所平台）",
        },
      },
      { verified: false, reason: "not_found" },
    );

    const offTopicThird = {
      sections: [
        { title: "形态", paragraph: "一段话。", points: [] },
        { title: "生境分布", paragraph: "", points: ["生于针叶林。"] },
        { title: "烹饪与药用方法", paragraph: "", points: ["市场常见栽培种。"] },
        { title: "多余第四栏", paragraph: "", points: ["不应出现。"] },
      ],
      fun_fact: "",
    };
    const profile = normalizeFungiProfile(offTopicThird, id);
    assert.equal(profile.sections.length, 3);
    assert.equal(profile.sections[0].title, "辨识要点");
    assert.equal(profile.sections[0].paragraph, "");
    assert.deepEqual(profile.sections[0].points, ["一段话。"]);
    assert.equal(profile.sections[2].title, "安全与采食提醒");
    assert.ok(profile.sections[2].points.some((p) => p.includes("国家二级")));
    assert.ok(profile.sections[2].points.some((p) => p.includes("无法作为可食用依据")));
    assert.equal(profile.fun_fact, "暂未取得可核实的趣闻资料。");
    assert.deepEqual(normalizeFungiProfile(profile, id), profile);
  });

  it("keeps uncertain, degraded, or other-category responses out of the completed fungi profile flow", () => {
    for (const [category, confidence] of [
      ["fungi", 0.5],
      ["plant", 0.95],
      ["animal", 0.95],
    ] as const) {
      const parsed = safeParseIdentifyAnswer(
        JSON.stringify({
          status: "identified",
          reply_markdown: "待核对。",
          identification: {
            ...facts(),
            category,
            confidence,
            fungi_tags: extras,
            fungi_appearance: "外形——描写",
            fungi_profile: rawProfile(),
          },
        }),
      );
      const guarded = enforceSafetyAndConfidenceRules(parsed.parsed);
      assert.equal(guarded.identification?.fungi_tags, undefined);
      assert.equal(guarded.identification?.fungi_appearance, undefined);
      assert.equal(guarded.identification?.fungi_profile, undefined);
      if (category === "fungi") {
        assert.equal(guarded.status, "needs_more_info");
        assert.ok(guarded.reply_markdown.includes("无法作为可食用依据"));
      }
    }
  });
});
