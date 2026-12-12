import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { POST as identifyPOST } from "../app/api/identify/route";
import { getMobileTopAction } from "../components/BioLensApp";
import { DesktopLeftAuxPanel } from "../components/DesktopLeftAuxPanel";
import { DesktopResultDialog } from "../components/DesktopResultDialog";
import { ExpertChatPanel } from "../components/ExpertChatPanel";
import {
  IdentifyingProgressCard,
  IdentifyResultView,
} from "../components/IdentifyResultView";
import { ProfileTags } from "../components/ProfileTags";
import { isSafeImageFailed, SafeImage } from "../components/SafeImage";
import { lookupAnimalProtection } from "../lib/animal-conservation";
import animalSnapshot from "../lib/data/animal-protection.json";
import { normalizeAnimalProfile } from "../lib/animal-profile";
import { normalizeAnimalAppearance, normalizeAnimalTags } from "../lib/animal-tags";
import { formatTokenCount } from "../lib/context-window";
import {
  normalizeFungiAppearance,
  normalizeFungiProfile,
  normalizeFungiTags,
} from "../lib/fungi-profile";
import {
  deleteFieldGuideEntry,
  exportFieldGuideMarkdown,
  MAX_FIELD_GUIDE_ENTRIES,
  saveFieldGuideEntry,
  toggleFavoriteFieldGuideEntry,
} from "../lib/field-guide-db";
import { buildChatContents, buildSpecimenImageParts } from "../lib/genai";
import {
  extractActualDataUrlMime,
  sanitizeExifCoords,
  sanitizeExifDate,
  type PreparedPhoto,
} from "../lib/image-utils";
import { clearINaturalistCache, verifyWithINaturalist } from "../lib/inaturalist";
import { resolveMockChatResponse, resolveMockIdentifyResponse } from "../lib/mock-data";
import {
  normalizeInsectAppearance,
  normalizeInsectProfile,
  normalizeInsectTags,
} from "../lib/insect-profile";
import { normalizePlantProfile, plantProfileToMarkdown } from "../lib/plant-profile";
import { collectReferenceGallery } from "../lib/reference-gallery";
import { clearCommonsCache } from "../lib/wikimedia-commons";
import {
  appendRiskNotes,
  enforceSafetyAndConfidenceRules,
  safeParseIdentifyAnswer,
} from "../lib/safe-json";
import {
  ChatIdentificationContextSchema,
  IdentificationSchema,
  PlantProfileSchema,
  type AgentIdentifyResponse,
  type ChatMessage,
  type FieldGuideEntry,
} from "../lib/schema";
import { runExpertChatTurn, trimChatHistory } from "../lib/use-expert-chat";
import { clearWikipediaCache, lookupWikipediaSummary } from "../lib/wikipedia";

function samplePhoto(): PreparedPhoto {
  return {
    id: "p1",
    fileName: "leaf.jpg",
    mimeType: "image/jpeg",
    base64: "AAAA",
    previewUrl: "data:image/jpeg;base64,AAAA",
    thumbnailDataUrl: "data:image/jpeg;base64,AAAA",
    sizeBytes: 3,
    hasExifTime: false,
    hasExifGps: false,
  };
}

describe("expert chat rollback, retry payload and AbortController", () => {
  it("rolls back optimistic history and preserves draft text/photos when /api/chat fails", async () => {
    const previousMessages: ChatMessage[] = [
      { role: "user", content: "上一轮问题" },
      { role: "assistant", content: "上一轮答复" },
    ];
    const optimisticSnapshots: ChatMessage[][] = [];
    const controller = new AbortController();
    const photo = samplePhoto();

    const outcome = await runExpertChatTurn({
      text: "它的叶子发黄怎么处理？",
      photos: [photo],
      previousMessages,
      result: null,
      signal: controller.signal,
      getAbortReason: () => null,
      onOptimisticHistory: (next) => optimisticSnapshots.push(next),
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: "模型服务繁忙（503）" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        }),
    });

    assert.equal(optimisticSnapshots.length, 1);
    assert.equal(optimisticSnapshots[0].length, 3);
    assert.equal(outcome.kind, "error");
    if (outcome.kind === "error") {
      assert.equal(outcome.message, "模型服务繁忙（503）");
      assert.deepEqual(outcome.previousMessages, previousMessages);
      assert.equal(outcome.restoredText, "它的叶子发黄怎么处理？");
      assert.deepEqual(outcome.restoredPhotos, [photo]);
    }
  });

  it("returns user-aborted outcome cleanly when AbortController cancels in-flight chat", async () => {
    const previousMessages: ChatMessage[] = [];
    const controller = new AbortController();
    let abortReason: "user" | "unmount" | null = null;
    const photo = samplePhoto();

    const outcome = await runExpertChatTurn({
      text: "请对比这两张叶子",
      photos: [photo],
      previousMessages,
      result: null,
      signal: controller.signal,
      getAbortReason: () => abortReason,
      onOptimisticHistory: () => {},
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
          abortReason = "user";
          controller.abort();
        }),
    });

    assert.equal(outcome.kind, "aborted");
    if (outcome.kind === "aborted") {
      assert.equal(outcome.reason, "user");
      assert.deepEqual(outcome.previousMessages, previousMessages);
      assert.equal(outcome.restoredText, "请对比这两张叶子");
      assert.deepEqual(outcome.restoredPhotos, [photo]);
    }
  });

  it("distinguishes unmount aborts so stale requests never pollute a new session", async () => {
    const controller = new AbortController();
    let abortReason: "user" | "unmount" | null = null;

    const outcome = await runExpertChatTurn({
      text: "切换会话前的问题",
      photos: [],
      previousMessages: [],
      result: null,
      signal: controller.signal,
      getAbortReason: () => abortReason,
      onOptimisticHistory: () => {},
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
          abortReason = "unmount";
          controller.abort();
        }),
    });

    assert.equal(outcome.kind, "aborted");
    if (outcome.kind === "aborted") {
      assert.equal(outcome.reason, "unmount");
    }
  });

  it("appends assistant reply and usage cleanly when retry succeeds", async () => {
    const previousMessages: ChatMessage[] = [];
    const controller = new AbortController();

    const outcome = await runExpertChatTurn({
      text: "需要多少光照？",
      photos: [],
      previousMessages,
      result: null,
      signal: controller.signal,
      getAbortReason: () => null,
      onOptimisticHistory: () => {},
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            reply_markdown: "喜明亮散射光，避免烈日直晒。",
            pipeline_trace: [],
            usage: {
              prompt_tokens: 100,
              candidates_tokens: 40,
              thoughts_tokens: 10,
              total_tokens: 150,
              context_window: 262144,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });

    assert.equal(outcome.kind, "success");
    if (outcome.kind === "success") {
      assert.equal(outcome.history.length, 2);
      assert.equal(outcome.history[0].role, "user");
      assert.equal(outcome.history[1].role, "assistant");
      assert.equal(outcome.history[1].content, "喜明亮散射光，避免烈日直晒。");
      assert.equal(outcome.usage?.total_tokens, 150);
    }
  });
});

describe("SafeImage src-scoped failure state", () => {
  it("resets failure state automatically when src changes to another URL", () => {
    assert.equal(isSafeImageFailed(undefined, null), true);
    assert.equal(isSafeImageFailed("", null), true);
    assert.equal(isSafeImageFailed("https://a.example/broken.jpg", null), false);
    assert.equal(
      isSafeImageFailed(
        "https://a.example/broken.jpg",
        "https://a.example/broken.jpg",
      ),
      true,
    );
    assert.equal(
      isSafeImageFailed(
        "https://a.example/recovered.jpg",
        "https://a.example/broken.jpg",
      ),
      false,
    );

    const html = renderToStaticMarkup(
      createElement(SafeImage, {
        src: "https://a.example/recovered.jpg",
        alt: "测试图",
      }),
    );
    assert.match(html, /<img[^>]+src="https:\/\/a\.example\/recovered\.jpg"/);
  });
});

describe("mobile top navigation action under capture lock", () => {
  it("never routes locked finished or saved views into a frozen capture edit screen", () => {
    assert.equal(
      getMobileTopAction({
        isIdentifying: true,
        hasSavedReturnState: false,
        isCaptureLocked: false,
      }),
      "cancel",
    );
    assert.equal(
      getMobileTopAction({
        isIdentifying: false,
        hasSavedReturnState: true,
        isCaptureLocked: true,
      }),
      "return",
    );
    assert.equal(
      getMobileTopAction({
        isIdentifying: false,
        hasSavedReturnState: false,
        isCaptureLocked: true,
      }),
      "new_session",
    );
    assert.equal(
      getMobileTopAction({
        isIdentifying: false,
        hasSavedReturnState: false,
        isCaptureLocked: false,
      }),
      "edit_capture",
    );
  });
});

describe("unified report verification badge and identify cancellation UI", () => {
  it("omits the legacy verification pill consistently across plant, animal, insect, and fungi structured reports while keeping it on legacy/other reports", () => {
    const renderView = (result: AgentIdentifyResponse) =>
      renderToStaticMarkup(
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

    const baseVerification = { source: "inaturalist" as const, taxon_id: 42 };

    const plantId = IdentificationSchema.parse({
      category: "plant",
      common_name: "银杏",
      scientific_name: "Ginkgo biloba",
      confidence: 0.95,
      verification: baseVerification,
    });
    plantId.plant_profile = normalizePlantProfile(undefined, plantId);

    const animalId = IdentificationSchema.parse({
      category: "animal",
      common_name: "赤狐",
      scientific_name: "Vulpes vulpes",
      confidence: 0.95,
      verification: baseVerification,
    });
    animalId.animal_tags = normalizeAnimalTags([], animalId);
    animalId.animal_appearance = normalizeAnimalAppearance("赤褐毛色——蓬松长尾", animalId);
    animalId.animal_profile = normalizeAnimalProfile(undefined, animalId);

    const insectId = IdentificationSchema.parse({
      category: "insect",
      common_name: "七星瓢虫",
      scientific_name: "Coccinella septempunctata",
      confidence: 0.95,
      verification: baseVerification,
    });
    insectId.insect_tags = normalizeInsectTags([], insectId);
    insectId.insect_appearance = normalizeInsectAppearance("红鞘黑点——圆润光泽", insectId);
    insectId.insect_profile = normalizeInsectProfile(undefined, insectId);

    const fungiId = IdentificationSchema.parse({
      category: "fungi",
      common_name: "松口蘑",
      scientific_name: "Tricholoma matsutake",
      confidence: 0.95,
      verification: baseVerification,
    });
    fungiId.fungi_tags = normalizeFungiTags([], fungiId);
    fungiId.fungi_appearance = normalizeFungiAppearance("浅褐菌盖——粗壮菌柄", fungiId);
    fungiId.fungi_profile = normalizeFungiProfile(undefined, fungiId);

    for (const id of [plantId, animalId, insectId, fungiId]) {
      const html = renderView({
        status: "identified",
        reply_markdown: id.plant_profile ? plantProfileToMarkdown(id.plant_profile) : "正文",
        clarification_questions: [],
        pipeline_trace: [],
        identification: id,
      });
      assert.ok(
        !html.includes("iNaturalist 已核验"),
        `${id.category} structured report should omit the legacy verification pill`,
      );
      assert.ok(!html.includes("Gemma 4 视觉识别"));
    }

    const legacyOtherId = IdentificationSchema.parse({
      category: "other",
      common_name: "示例生物",
      scientific_name: "Example organism",
      confidence: 0.9,
      verification: baseVerification,
    });
    const otherHtml = renderView({
      status: "identified",
      reply_markdown: "通用报告正文",
      clarification_questions: [],
      pipeline_trace: [],
      identification: legacyOtherId,
    });
    assert.ok(otherHtml.includes("iNaturalist 已核验 #42"));
  });

  it("keeps the cancel button in DesktopResultDialog only, not inside IdentifyingProgressCard", () => {
    const progressHtml = renderToStaticMarkup(
      createElement(IdentifyingProgressCard, { compact: true }),
    );
    assert.ok(!progressHtml.includes("取消"));

    const dialogHtml = renderToStaticMarkup(
      createElement(DesktopResultDialog, {
        result: null,
        isIdentifying: true,
        errorMessage: null,
        isSaved: false,
        messages: [],
        onMessagesChange() {},
        onSaveToGuide() {},
        onExportMarkdown() {},
        onStartFollowupCapture() {},
        onRetryIdentify() {},
        onCancelIdentify() {},
      }),
    );
    assert.ok(dialogHtml.includes("取消识别"));
  });
});

describe("second-pass bugfix regressions", () => {
  it("injects national protection warnings into plant_profile sections and never outputs empty points", () => {
    const protectedNonToxic = IdentificationSchema.parse({
      category: "plant",
      common_name: "银杏",
      scientific_name: "Ginkgo biloba",
      confidence: 0.96,
      risk_notes: "",
      verification: {
        source: "inaturalist",
        taxon_id: 54764,
        plant_conservation: {
          scientific_name: "Ginkgo biloba",
          checked_at: "2026-12-07T00:00:00Z",
          protection: {
            level: "国家一级",
            source_url: "https://www.plantplus.cn/bhzw/info/1",
            source_title: "国家重点保护野生植物名录（2021版，中科院植物所平台）",
          },
          selected_tag: { label: "保护级别", value: "国家一级" },
        },
      },
    });
    const rawNonToxic = {
      fragrance_featured: false,
      tags: [
        { label: "叶形", value: "扇形二裂" },
        { label: "树型", value: "落叶大乔木" },
        { label: "季相", value: "秋叶金黄" },
        { label: "生态", value: "活化石植物" },
      ],
      appearance: "扇形碧叶舒展如蝶——秋风起时渐染澄澈金黄",
      sections: [
        { title: "辨识要点", paragraph: "", points: ["叶片呈典型扇形，叶脉二叉分枝。"] },
        { title: "季相与观赏", paragraph: "", points: ["秋季整树转黄，极具观赏价值。"] },
        { title: "栽培与养护", paragraph: "", points: ["喜全日照与排水良好的深厚土壤。"] },
      ],
      notice_type: "none",
      fun_fact: "银杏是现存最古老的裸子植物类群之一。",
    };

    const profile = normalizePlantProfile(rawNonToxic, protectedNonToxic);
    assert.ok(PlantProfileSchema.safeParse(profile).success);
    assert.equal(profile.sections[2].title, "栽培与养护");
    assert.ok(
      profile.sections[2].points.some((p) => p.includes("国家一级") && p.includes("请勿采挖野生植株")),
    );
    assert.ok(plantProfileToMarkdown(profile).includes("请勿采挖野生植株"));
    // Re-normalizing is idempotent
    assert.deepEqual(normalizePlantProfile(profile, protectedNonToxic), profile);

    // Toxic + protected plant keeps toxicity points AND appends national protection
    const protectedToxic = { ...protectedNonToxic, risk_notes: "种子外种皮汁液致敏，生食果仁有毒。" };
    const rawToxic = {
      ...rawNonToxic,
      notice_type: "safety",
      sections: [
        rawNonToxic.sections[0],
        rawNonToxic.sections[1],
        { title: "安全提醒", paragraph: "", points: ["处理白果外种皮建议佩戴手套，切勿生食。"] },
      ],
    };
    const toxicProfile = normalizePlantProfile(rawToxic, protectedToxic);
    assert.ok(toxicProfile.sections[2].points.some((p) => p.includes("佩戴手套")));
    assert.ok(toxicProfile.sections[2].points.some((p) => p.includes("国家一级")));

    // Empty risk_notes + notice_type=safety + non-notice 3rd heading still satisfies PlantSectionSchema min(1)
    const emptyRiskFacts = IdentificationSchema.parse({
      category: "plant",
      common_name: "测试植物",
      scientific_name: "Testus plantus",
      confidence: 0.9,
      risk_notes: "",
    });
    const malformedSafety = normalizePlantProfile(
      { ...rawNonToxic, notice_type: "safety" },
      emptyRiskFacts,
    );
    assert.ok(PlantProfileSchema.safeParse(malformedSafety).success);
    assert.equal(malformedSafety.sections[2].title, "安全提醒");
    assert.ok(malformedSafety.sections[2].points.length >= 1);
  });

  it("sanitizes accidental LaTeX notation in animal, insect, and fungi tags, appearances, and profiles", () => {
    const animalFacts = IdentificationSchema.parse({
      category: "animal",
      common_name: "示例鸟",
      scientific_name: "Avis example",
      confidence: 0.92,
    });
    const animalTags = normalizeAnimalTags(
      [{ label: "体长", value: "$15\\sim 20\\text{ cm}$" }],
      animalFacts,
    );
    assert.equal(animalTags.find((t) => t.label === "体长")?.value, "15~20 cm");
    assert.equal(
      normalizeAnimalAppearance("翼展 $30\\times 2\\text{ cm}$——适温 $20^\\circ\\text{C}$", animalFacts),
      "翼展 30× 2 cm——适温 20°C",
    );
    const animalProfile = normalizeAnimalProfile(
      {
        sections: [
          { title: "辨识要点", paragraph: "体长 $15\\text{ cm}$。", points: ["置信度 $\\geq 90\\%$。"] },
          { title: "适温 $10\\sim 25^\\circ C$", paragraph: "", points: ["常见于林缘。"] },
          { title: "观察建议", paragraph: "", points: ["保持 $\\geq 5\\text{ m}$ 距离。"] },
        ],
        fun_fact: "飞行速度可达 $40\\text{ km/h}$。",
      },
      animalFacts,
    );
    assert.equal(animalProfile.sections[0].paragraph, "体长 15 cm。");
    assert.equal(animalProfile.sections[0].points[0], "置信度 ≥ 90%。");
    assert.equal(animalProfile.sections[1].title, "适温 10~25℃");
    assert.equal(animalProfile.fun_fact, "飞行速度可达 40 km/h。");

    const fungiFacts = IdentificationSchema.parse({
      category: "fungi",
      common_name: "示例菌",
      scientific_name: "Fungus example",
      confidence: 0.92,
    });
    const fungiTags = normalizeFungiTags(
      [{ label: "菌盖直径", value: "$5\\sim 10\\text{ cm}$" }],
      fungiFacts,
    );
    assert.equal(fungiTags.find((t) => t.label === "菌盖直径")?.value, "5~10 cm");
    const fungiProfile = normalizeFungiProfile(
      {
        sections: [
          { title: "辨识要点", paragraph: "", points: ["孢子约 $8\\times 5\\mu\\text{m}$。"] },
          { title: "生境与温度", paragraph: "", points: ["多见于 $15\\sim 22^\\circ C$。"] },
          { title: "安全提醒", paragraph: "", points: ["含 $\\alpha$-鹅膏毒肽风险。"] },
        ],
        fun_fact: "子实体含水量常 $\\geq 85\\%$。",
      },
      fungiFacts,
    );
    assert.equal(fungiProfile.sections[0].points[0], "孢子约 8× 5μm。");
    assert.equal(fungiProfile.sections[1].points[0], "多见于 15~22℃。");
    assert.equal(fungiProfile.sections[2].points[0], "含 α-鹅膏毒肽风险。");
    assert.equal(fungiProfile.fun_fact, "子实体含水量常 ≥ 85%。");

    // Hybrid scientific_name, taxonomy.species, common_name, and key_visual_features also sanitize LaTeX
    const hybridParsed = safeParseIdentifyAnswer(
      JSON.stringify({
        status: "identified",
        reply_markdown: "染井吉野樱报告。",
        identification: {
          category: "plant",
          common_name: "染井吉野樱",
          scientific_name: "Prunus $\\times\\ yedoensis",
          taxonomy: {
            family: "蔷薇科 (Rosaceae)",
            genus: "李属 (Prunus)",
            species: "染井吉野樱 (Prunus $\\times\\ yedoensis)",
          },
          confidence: 0.94,
          key_visual_features: ["花径约 $3\\sim 4\\text{ cm}$"],
          habitat_and_care: "适温 $15\\sim 25^\\circ C$。",
        },
      }),
    );
    const hybridGuarded = enforceSafetyAndConfidenceRules(hybridParsed.parsed);
    assert.equal(hybridGuarded.identification?.scientific_name, "Prunus × yedoensis");
    assert.equal(
      hybridGuarded.identification?.taxonomy.species,
      "染井吉野樱 (Prunus × yedoensis)",
    );
    assert.equal(hybridGuarded.identification?.key_visual_features[0], "花径约 3~4 cm");
  });

  it("handles non-JSON 413 and 502 chat error responses cleanly without leaking SyntaxError", async () => {
    const controller413 = new AbortController();
    const res413 = await runExpertChatTurn({
      text: "帮我看看这张图",
      photos: [],
      previousMessages: [],
      result: null,
      signal: controller413.signal,
      getAbortReason: () => null,
      onOptimisticHistory: () => {},
      fetchImpl: async () => new Response("Request Entity Too Large", { status: 413 }),
    });
    assert.equal(res413.kind, "error");
    if (res413.kind === "error") {
      assert.match(res413.message, /HTTP 413/);
      assert.ok(!res413.message.includes("JSON"));
    }

    const controller502 = new AbortController();
    const res502 = await runExpertChatTurn({
      text: "再问一个问题",
      photos: [],
      previousMessages: [],
      result: null,
      signal: controller502.signal,
      getAbortReason: () => null,
      onOptimisticHistory: () => {},
      fetchImpl: async () =>
        new Response("<!DOCTYPE html><html><body>502 Bad Gateway</body></html>", {
          status: 502,
          headers: { "Content-Type": "text/html" },
        }),
    });
    assert.equal(res502.kind, "error");
    if (res502.kind === "error") {
      assert.match(res502.message, /HTTP 502/);
      assert.ok(!res502.message.includes("Unexpected token"));
    }
  });

  it("keeps field guide entries sorted and capped consistently and excludes legacy conservation_status for plants", async () => {
    const baseResult: AgentIdentifyResponse = {
      status: "identified",
      reply_markdown: "报告正文",
      clarification_questions: [],
      pipeline_trace: [],
    };
    const makeEntry = (id: string, iso: string): FieldGuideEntry => ({
      id,
      createdAt: iso,
      updatedAt: iso,
      thumbnails: [],
      result: baseResult,
      chatHistory: [],
      favorite: false,
    });

    // Save 101 entries; result must be capped to MAX_FIELD_GUIDE_ENTRIES and sorted desc
    let latestList: FieldGuideEntry[] = [];
    for (let i = 0; i <= MAX_FIELD_GUIDE_ENTRIES; i += 1) {
      const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      latestList = await saveFieldGuideEntry(makeEntry(`entry_${i}`, ts));
    }
    assert.equal(latestList.length, MAX_FIELD_GUIDE_ENTRIES);
    assert.equal(latestList[0].id, `entry_${MAX_FIELD_GUIDE_ENTRIES}`);
    assert.equal(latestList.at(-1)?.id, "entry_1");

    // Toggling favorite on the oldest surviving entry bumps its updatedAt and moves it to top
    const afterToggle = await toggleFavoriteFieldGuideEntry("entry_1");
    assert.equal(afterToggle[0].id, "entry_1");
    assert.equal(afterToggle[0].favorite, true);

    // Clean up memory fallback entries
    for (const item of afterToggle) {
      await deleteFieldGuideEntry(item.id);
    }

    // Plant profile omits legacy unverified/LC conservation_status in export and chat brief
    const plantId = IdentificationSchema.parse({
      category: "plant",
      common_name: "龟背竹",
      scientific_name: "Monstera deliciosa",
      confidence: 0.94,
      verification: {
        source: "inaturalist",
        taxon_id: 122521,
        conservation_status: "LC 无危 (IUCN)",
      },
    });
    plantId.plant_profile = normalizePlantProfile(undefined, plantId);
    const plantRes: AgentIdentifyResponse = {
      status: "identified",
      reply_markdown: plantProfileToMarkdown(plantId.plant_profile),
      clarification_questions: [],
      pipeline_trace: [],
      identification: plantId,
    };
    const exported = exportFieldGuideMarkdown({
      id: "plant-lc",
      createdAt: "2026-12-07T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
      thumbnails: [],
      result: plantRes,
      chatHistory: [],
      favorite: false,
    });
    assert.ok(!exported.includes("LC 无危"));
    const { personaPreamble } = buildChatContents({
      messages: [{ role: "user", content: "怎么养？" }],
      identificationContext: ChatIdentificationContextSchema.parse(plantRes),
    });
    assert.ok(!personaPreamble.includes("LC 无危"));
  });

  it("reads actual MIME type from dataUrl when canvas WebP encoding falls back to PNG, and validates Wikipedia URL protocols", async () => {
    assert.equal(
      extractActualDataUrlMime("data:image/png;base64,iVBORw0KGgo=", "image/webp"),
      "image/png",
    );
    assert.equal(
      extractActualDataUrlMime("data:image/jpeg;base64,/9j/4AAQ", "image/jpeg"),
      "image/jpeg",
    );

    clearWikipediaCache();
    const res = await lookupWikipediaSummary(
      { preferred_language: "en", query_zh: "测试", query_en: "Test" },
      async () =>
        new Response(
          JSON.stringify({
            title: "Test",
            thumbnail: { source: "javascript:alert(1)" },
            content_urls: { desktop: { page: "javascript:alert(2)" } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    assert.equal(res.found, true);
    if (res.found) {
      assert.equal(res.reference_image_url, undefined);
      assert.match(res.wikipedia_url, /^https:\/\/en\.wikipedia\.org\/wiki\//);
    }
    clearWikipediaCache();
  });

  it("attaches authorized per-photo EXIF metadata beside image parts instead of mixing it into the species archive", () => {
    const photo1Base64 = Buffer.from("photo-1").toString("base64");
    const photo2Base64 = Buffer.from("photo-2").toString("base64");
    const context = {
      capturedAt: "2026-04-10T14:30:00+08:00",
      lat: 30.2512,
      lng: 120.1634,
      locationName: "杭州植物园",
    };
    const res: AgentIdentifyResponse = {
      status: "identified",
      reply_markdown: "染井吉野樱识别报告。",
      clarification_questions: [],
      pipeline_trace: [],
      identification: IdentificationSchema.parse({
        category: "plant",
        common_name: "染井吉野樱",
        scientific_name: "Prunus × yedoensis",
        confidence: 0.95,
      }),
    };

    // Multi-photo chat: each photo gets its own adjacent metadata part, and personaPreamble stays pure species archive
    const built = buildChatContents({
      messages: [{ role: "user", content: "这两张照片分别是什么时候在哪拍的？" }],
      identificationContext: ChatIdentificationContextSchema.parse({
        ...res,
        context,
        images: [
          {
            mimeType: "image/jpeg",
            data: photo1Base64,
            metadata: {
              capturedAt: "2026-04-10T14:30:00+08:00",
              lat: 30.2512,
              lng: 120.1634,
            },
          },
          {
            mimeType: "image/jpeg",
            data: photo2Base64,
            metadata: {
              capturedAt: "2026-04-10T14:35:00+08:00",
              lat: 30.2599,
              lng: 120.1701,
            },
          },
        ],
      }),
    });

    // Species archive (personaPreamble) does NOT contain capture time/GPS/location
    assert.ok(!built.personaPreamble.includes("2026-04-10T14:30:00+08:00"));
    assert.ok(!built.personaPreamble.includes("30.2512"));
    assert.ok(!built.personaPreamble.includes("杭州植物园"));

    // Turn 0 interleaves each image with its own adjacent metadata text part
    const turn0Parts = built.contents[0]?.parts ?? [];
    assert.equal(turn0Parts[0]?.inlineData?.data, photo1Base64);
    assert.match(turn0Parts[1]?.text ?? "", /原始样本照片 1 拍摄信息.*2026-04-10T14:30:00\+08:00.*30\.2512.*120\.1634/);
    assert.equal(turn0Parts[2]?.inlineData?.data, photo2Base64);
    assert.match(turn0Parts[3]?.text ?? "", /原始样本照片 2 拍摄信息.*2026-04-10T14:35:00\+08:00.*30\.2599.*120\.1701/);
    assert.match(turn0Parts[4]?.text ?? "", /以上原始样本照片的观测地点】杭州植物园/);

    // Single-photo helper also combines EXIF + location beside the single photo
    const singleParts = buildSpecimenImageParts(
      [{ mimeType: "image/jpeg", data: photo1Base64, metadata: { capturedAt: context.capturedAt, lat: context.lat, lng: context.lng } }],
      context,
      "样本照片",
    );
    assert.equal(singleParts.length, 2);
    assert.equal(singleParts[0]?.inlineData?.data, photo1Base64);
    assert.match(singleParts[1]?.text ?? "", /样本照片拍摄环境.*2026-04-10T14:30:00\+08:00.*30\.2512.*杭州植物园/);

    // Fallback when there are no specimen images still preserves context in the user turn
    const noImageBuilt = buildChatContents({
      messages: [{ role: "user", content: "拍摄时间是什么时候？" }],
      identificationContext: ChatIdentificationContextSchema.parse({
        ...res,
        context,
      }),
    });
    const fallbackText = noImageBuilt.contents[0]?.parts?.[0]?.text ?? "";
    assert.ok(fallbackText.includes("2026-04-10T14:30:00+08:00"));
    assert.ok(fallbackText.includes("30.2512"));
    assert.ok(fallbackText.includes("杭州植物园"));

    const exported = exportFieldGuideMarkdown({
      id: "exif-export",
      createdAt: "2026-12-07T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
      thumbnails: [],
      context,
      result: res,
      chatHistory: [],
      favorite: false,
    });
    assert.ok(exported.includes("**拍摄时间**"));
    assert.ok(exported.includes("30.2512, 120.1634"));
  });
});

describe("third-pass bugfix regressions", () => {
  it("deduplicates government protection warnings in animal_profile section 3 while preserving real contact risks", () => {
    const id = IdentificationSchema.parse({
      category: "animal",
      common_name: "大熊猫",
      scientific_name: "Ailuropoda melanoleuca",
      confidence: 0.96,
      risk_notes: "野生大熊猫具有一定攻击性，请保持安全距离。",
      verification: {
        source: "inaturalist",
        taxon_id: 41663,
        animal_conservation: {
          scientific_name: "Ailuropoda melanoleuca",
          checked_at: "2026-12-07T00:00:00Z",
          protection: {
            level: "国家一级",
            source_url: "https://lhsr.sh.gov.cn/gjzdbhysdwml/",
            source_title: "国家重点保护野生动物名录",
          },
          selected_tag: { label: "保护级别", value: "国家一级" },
        },
      },
    });
    // Simulate app/api/identify/route.ts appending its protection note to risk_notes
    id.risk_notes = appendRiskNotes(
      id.risk_notes ?? "",
      "该物种在政府公开名录中属于国家一级；名录归属不能判断本图个体的野生来源，请勿惊扰或擅自捕捉野生个体。",
    );

    const profile = normalizeAnimalProfile(
      {
        sections: [
          { title: "辨识要点", paragraph: "", points: ["黑白毛色与黑眼圈清晰可见。"] },
          { title: "食性与栖息", paragraph: "", points: ["主食箭竹等竹类植物。"] },
          { title: "观察与保护", paragraph: "", points: ["切勿投喂或近距离围观。"] },
        ],
        fun_fact: "大熊猫前掌拥有由腕骨演化而成的伪拇指。",
      },
      id,
    );

    const protectionPoints = profile.sections[2].points.filter((p) =>
      p.includes("国家一级"),
    );
    assert.equal(protectionPoints.length, 1);
    assert.ok(
      profile.sections[2].points.some((p) => p.includes("野生大熊猫具有一定攻击性")),
    );
  });

  it("matches Pseudocalotes kingdonwardi (西藏拟树蜥) and has no Latin text leaked into sanyou common_name", () => {
    const unavailable = { verified: false as const, reason: "timeout_or_error" as const };
    const matched = lookupAnimalProtection("Pseudocalotes kingdonwardi", unavailable);
    assert.equal(matched?.level, "三有动物");
    assert.equal(
      animalSnapshot.sanyou.filter((row) => /[A-Za-z]/.test(row.common_name)).length,
      0,
    );
  });

  it("preserves strict user/model role alternation after 100-message truncation and stamps stable message IDs", async () => {
    const messages101: ChatMessage[] = Array.from({ length: 101 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `消息 ${i + 1}`,
    }));
    const trimmed = trimChatHistory(messages101, 100);
    assert.equal(trimmed[0].role, "user");
    assert.equal(trimmed.length, 99);

    // Even if malformed assistant-first history arrives at buildChatContents with specimen images,
    // roles strictly alternate user -> model -> user ...
    const built = buildChatContents({
      messages: [
        { role: "assistant", content: "孤立历史回复" },
        { role: "user", content: "当前追问" },
      ],
      identificationContext: ChatIdentificationContextSchema.parse({
        status: "identified",
        reply_markdown: "龟背竹报告",
        images: [{ mimeType: "image/jpeg", data: Buffer.from("img").toString("base64") }],
      }),
    });
    for (let i = 1; i < built.contents.length; i += 1) {
      assert.notEqual(
        built.contents[i].role,
        built.contents[i - 1].role,
        `Consecutive duplicate role at index ${i}`,
      );
    }

    const controller = new AbortController();
    const outcome = await runExpertChatTurn({
      text: "测试 ID",
      photos: [],
      previousMessages: [],
      result: null,
      signal: controller.signal,
      getAbortReason: () => null,
      onOptimisticHistory: () => {},
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            reply_markdown: "已收到。",
            pipeline_trace: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    assert.equal(outcome.kind, "success");
    if (outcome.kind === "success") {
      assert.ok(outcome.history[0].id);
      assert.ok(outcome.history[1].id);
      assert.notEqual(outcome.history[0].id, outcome.history[1].id);
    }
  });

  it("filters placeholder EXIF dates, Null Island (0, 0) GPS, overlong strings, and keeps formatTokenCount monotonic", () => {
    assert.equal(sanitizeExifDate("0000:00:00 00:00:00"), undefined);
    assert.equal(sanitizeExifDate(new Date(0, -1, 0)), undefined);
    assert.equal(sanitizeExifDate("x".repeat(150))?.length, 100);
    assert.ok(sanitizeExifDate(new Date(2026, 3, 10, 14, 30, 0))?.startsWith("2026-04-10T14:30:00"));

    assert.deepEqual(sanitizeExifCoords({ latitude: 0, longitude: 0 }), {});
    assert.deepEqual(sanitizeExifCoords({ latitude: 30.251234, longitude: 120.163456 }), {
      lat: 30.25123,
      lng: 120.16346,
    });

    assert.equal(formatTokenCount(99_999), "100.0K");
    assert.equal(formatTokenCount(100_000), "100K");
    assert.equal(formatTokenCount(262_144), "256K");
  });

  it("validates iNaturalist wikipedia_url protocol and serializes concurrent Field Guide mutations", async () => {
    clearINaturalistCache();
    const inatRes = await verifyWithINaturalist(
      "Testus unsafe",
      undefined,
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                id: 99999,
                name: "Testus unsafe",
                wikipedia_url: "javascript:alert(1)",
                ancestors: [{ rank: "kingdom", name: "Plantae" }],
                conservation_status: { status: "LC" },
                conservation_statuses: [],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    assert.equal(inatRes.verified, true);
    if (inatRes.verified) {
      assert.equal(inatRes.wikipedia_url, undefined);
    }
    clearINaturalistCache();

    const baseResult: AgentIdentifyResponse = {
      status: "identified",
      reply_markdown: "并发测试",
      clarification_questions: [],
      pipeline_trace: [],
    };
    const mk = (id: string): FieldGuideEntry => ({
      id,
      createdAt: "2026-12-07T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
      thumbnails: [],
      result: baseResult,
      chatHistory: [],
      favorite: false,
    });
    const results = await Promise.all([
      saveFieldGuideEntry(mk("concurrent_a")),
      saveFieldGuideEntry(mk("concurrent_b")),
      toggleFavoriteFieldGuideEntry("concurrent_a"),
    ]);
    const finalEntries = results[2];
    assert.ok(finalEntries.some((e) => e.id === "concurrent_a" && e.favorite));
    assert.ok(finalEntries.some((e) => e.id === "concurrent_b"));
    await Promise.all([
      deleteFieldGuideEntry("concurrent_a"),
      deleteFieldGuideEntry("concurrent_b"),
    ]);
  });

  it("renders four single-line ProfileTags as two compact pairs, retains full text, and locks ExpertChatPanel composer while identifying", () => {
    const fourTagsHtml = renderToStaticMarkup(
      createElement(ProfileTags, {
        label: "测试标签",
        tags: [
          { label: "分布", value: "中国西部（青海、西藏、新疆等）及中亚12个国家的高海拔山地" },
          { label: "濒危等级", value: "易危" },
          { label: "食性", value: "以竹类为主" },
          { label: "生活习性", value: "独居且昼伏夜出" },
        ],
      }),
    );
    assert.ok(!fourTagsHtml.includes("grid-cols-2"));
    assert.equal((fourTagsHtml.match(/class="flex min-w-0 items-start gap-2"/g) ?? []).length, 2);
    assert.ok(!fourTagsHtml.includes("flex-wrap"));
    assert.equal((fourTagsHtml.match(/whitespace-nowrap/g) ?? []).length, 4);
    assert.ok(!fourTagsHtml.includes("truncate"));
    assert.ok(!fourTagsHtml.includes("overflow-hidden"));
    assert.ok(!fourTagsHtml.includes("…"));
    assert.ok(fourTagsHtml.includes(">中国西部（青海、西藏、新疆等）及中亚12个国家的高海拔山地</span>"));
    assert.ok(fourTagsHtml.includes('title="分布：中国西部（青海、西藏、新疆等）及中亚12个国家的高海拔山地"'));

    const twoTagsHtml = renderToStaticMarkup(
      createElement(ProfileTags, {
        label: "测试标签",
        tags: [
          { label: "原产地", value: "东亚地区" },
          { label: "花期", value: "春季三至四月" },
        ],
      }),
    );
    assert.equal((twoTagsHtml.match(/whitespace-nowrap/g) ?? []).length, 2);
    assert.equal((twoTagsHtml.match(/class="flex min-w-0 items-start gap-2"/g) ?? []).length, 1);
    assert.equal(renderToStaticMarkup(createElement(ProfileTags, { label: "测试标签", tags: [] })), "");

    const lockedChatHtml = renderToStaticMarkup(
      createElement(ExpertChatPanel, {
        result: null,
        isIdentifying: true,
        messages: [],
        onMessagesChange() {},
        onNewSession() {},
        canReset: true,
      }),
    );
    assert.ok(lockedChatHtml.includes("正在进行物种辨识"));
    assert.ok(!lockedChatHtml.includes("新建识别"));
  });

  it("keeps gallery candidates Commons-only and parallelizes iNaturalist with protection lookup", async () => {
    // Wiki is now a separate text branch; candidate collection must never request it.
    clearWikipediaCache();
    clearCommonsCache();
    let wikiActive = false;
    let overlappedWikiAndCommons = false;
    const dupThumbUrl =
      "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Parallel_test_1.jpg/600px-Parallel_test_1.jpg";

    const gallery = await collectReferenceGallery(
      {
        scientificName: "Parallelus testus",
        commonName: "并发测试植物",
        wikipedia: null,
        wikipediaPlan: {
          preferred_language: "en",
          query_zh: "并发测试植物",
          query_en: "Parallelus testus",
        },
      },
      async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "en.wikipedia.org") {
          wikiActive = true;
          await new Promise((r) => setTimeout(r, 40));
          wikiActive = false;
          return new Response(
            JSON.stringify({
              title: "Parallelus testus",
              thumbnail: { source: dupThumbUrl },
              content_urls: {
                desktop: { page: "https://en.wikipedia.org/wiki/Parallelus_testus" },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.hostname === "commons.wikimedia.org") {
          if (wikiActive) overlappedWikiAndCommons = true;
          await new Promise((r) => setTimeout(r, 40));
          return new Response(
            JSON.stringify({
              batchcomplete: true,
              query: {
                pages: [1, 2, 3].map((n) => ({
                  title: `File:Parallel test ${n}.jpg`,
                  index: n,
                  imageinfo: [
                    {
                      url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/Parallel_test_${n}.jpg`,
                      thumburl: `https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Parallel_test_${n}.jpg/960px-Parallel_test_${n}.jpg`,
                      descriptionurl: `https://commons.wikimedia.org/wiki/File:Parallel_test_${n}.jpg`,
                      mime: "image/jpeg",
                      width: 1200,
                      height: 900,
                    },
                  ],
                })),
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      },
    );

    assert.equal(wikiActive, false); assert.equal(overlappedWikiAndCommons, false);
    assert.equal(gallery.images.length, 3);
    assert.deepEqual(
      gallery.images.map((img) => img.source),
      Array(3).fill("wikimedia_commons"),
    );
    // A file independently retrieved from Commons is no longer excluded by a Wiki lead.
    assert.equal(gallery.commons.images.length, 3);
    assert.deepEqual(
      gallery.commons.images.map((img) => img.title),
      ["Parallel test 1.jpg", "Parallel test 2.jpg", "Parallel test 3.jpg"],
    );
    clearWikipediaCache();
    clearCommonsCache();

    // 2. /api/identify resolves plant national protection from local snapshot with zero plantplus.cn HTTP requests
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    clearINaturalistCache();
    clearWikipediaCache();
    clearCommonsCache();
    process.env.GEMINI_API_KEY = "test-key-no-network";
    process.env.MOCK_MODE = "false";

    let plantPlusCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      if (url.hostname === "generativelanguage.googleapis.com") {
        const modelRequest = await req.json() as { tools?: Array<{ functionDeclarations: unknown[] }> };
        if (modelRequest.tools?.[0].functionDeclarations.length !== 1) {
          return json({
            candidates: [
              {
                finishReason: "STOP",
                content: {
                  role: "model",
                  parts: [
                    {
                      text: JSON.stringify({
                        status: "identified",
                        reply_markdown: "银杏报告。",
                        clarification_questions: [],
                        identification: {
                          category: "plant",
                          common_name: "银杏",
                          scientific_name: "Ginkgo biloba",
                          confidence: 0.96,
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          });
        }
        return json({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [{ text: JSON.stringify({ action: "skip", reason: "资料充分" }) }],
              },
            },
          ],
        });
      }
      if (url.hostname === "www.plantplus.cn") {
        plantPlusCalls += 1;
        throw new Error("Plant national protection should use local snapshot without HTTP requests");
      }
      if (url.hostname === "api.inaturalist.org") {
        await new Promise((r) => setTimeout(r, 20));
        return json({
          results: [
            {
              id: 54764,
              name: "Ginkgo biloba",
              rank: "species",
              preferred_common_name: "银杏",
              default_photo: { medium_url: "https://example.com/ginkgo.jpg" },
              conservation_status: { status: "EN" },
              conservation_statuses: [],
              ancestors: [{ rank: "kingdom", name: "Plantae", preferred_common_name: "植物界" }],
            },
          ],
        });
      }
      if (url.hostname === "commons.wikimedia.org") {
        return json({ batchcomplete: true, query: { pages: [] } });
      }
      return json({});
    }) as typeof fetch;

    try {
      const res = await identifyPOST(
        new Request("http://localhost/api/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            images: [{ mimeType: "image/jpeg", data: Buffer.from("ginkgo").toString("base64") }],
          }),
        }),
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as AgentIdentifyResponse;
      assert.equal(plantPlusCalls, 0, "plantplus.cn must not be requested over HTTP at runtime");
      assert.equal(body.identification?.verification.plant_conservation?.protection?.level, "国家一级");
      assert.match(body.identification?.verification.plant_conservation?.snapshot_date ?? "", /^\d{4}-\d{2}-\d{2}$/);
      assert.equal("species_level_only" in body.identification!.verification, false);
      assert.equal("notice_type" in body.identification!.plant_profile!, false);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
      if (originalMock === undefined) delete process.env.MOCK_MODE;
      else process.env.MOCK_MODE = originalMock;
      clearINaturalistCache();
      clearWikipediaCache();
      clearCommonsCache();
    }
  });

  it("wires chat pipeline_trace, identify usage, dynamic modelName, and omits removed unused fields", async () => {
    // 1. Chat turn preserves pipeline_trace and renders ThinkingDuration + dynamic modelName
    const controller = new AbortController();
    const chatTrace = [
      {
        step: "skill_load",
        status: "ok" as const,
        duration_ms: 4,
        detail: "读取植物 Skill",
      },
      {
        step: "gemma_chat",
        status: "ok" as const,
        duration_ms: 1400,
        detail: "完成专家答复",
        usage: {
          prompt_tokens: 900,
          candidates_tokens: 200,
          thoughts_tokens: 100,
          total_tokens: 1200,
          context_window: 262144,
          estimated: false,
        },
      },
    ];
    const outcome = await runExpertChatTurn({
      text: "需要经常浇水吗？",
      photos: [],
      previousMessages: [],
      result: null,
      signal: controller.signal,
      getAbortReason: () => null,
      onOptimisticHistory: () => {},
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            reply_markdown: "保持见干见湿即可。",
            thinking_summary: "结合天南星科根系特点判断。",
            pipeline_trace: chatTrace,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    assert.equal(outcome.kind, "success");
    if (outcome.kind === "success") {
      assert.equal(outcome.history[1].pipeline_trace?.length, 2);
      const desktopHtml = renderToStaticMarkup(
        createElement(DesktopResultDialog, {
          result: null,
          isIdentifying: false,
          errorMessage: null,
          isSaved: false,
          modelName: "gemma-4-custom-it",
          messages: outcome.history,
          onMessagesChange() {},
          onSaveToGuide() {},
          onExportMarkdown() {},
          onStartFollowupCapture() {},
          onRetryIdentify() {},
        }),
      );
      assert.ok(desktopHtml.includes("gemma-4-custom-it"));
      assert.ok(desktopHtml.includes("思考过程与调用链路"));
      assert.ok(desktopHtml.includes("思考用时 1.4 秒"));

      const mobileHtml = renderToStaticMarkup(
        createElement(ExpertChatPanel, {
          result: null,
          modelName: "gemma-4-custom-it",
          messages: outcome.history,
          onMessagesChange() {},
        }),
      );
      assert.ok(mobileHtml.includes("思考过程与调用链路"));
      assert.ok(mobileHtml.includes("思考用时 1.4 秒"));
    }

    // 2. DesktopLeftAuxPanel surfaces identify usage, per-step token usage, and dynamic modelName
    const mockIdentify = resolveMockIdentifyResponse({
      images: [{ mimeType: "image/jpeg", data: Buffer.from("img").toString("base64") }],
      mockScenario: "identified",
    });
    assert.equal("notice_type" in mockIdentify.identification!.plant_profile!, false);
    assert.equal("species_level_only" in mockIdentify.identification!.verification, false);
    mockIdentify.pipeline_trace[0].usage = {
      prompt_tokens: 500,
      candidates_tokens: 100,
      thoughts_tokens: 0,
      total_tokens: 600,
      context_window: 262144,
      estimated: false,
    };
    const auxHtml = renderToStaticMarkup(
      createElement(DesktopLeftAuxPanel, {
        result: mockIdentify,
        isIdentifying: false,
        modelName: "gemma-4-custom-it",
        recentEntries: [],
        onOpenRecentEntry() {},
      }),
    );
    assert.ok(auxHtml.includes("模型 Token 用量"));
    assert.ok(auxHtml.includes("3,620"));
    assert.ok(auxHtml.includes("600 tok"));
    assert.ok(auxHtml.includes("gemma-4-custom-it 思考过程"));

    // 3. Mock chat response no longer emits suggested_questions
    const mockChat = resolveMockChatResponse({
      messages: [{ role: "user", content: "怎么养？" }],
    });
    assert.equal("suggested_questions" in mockChat, false);

    // 4. SafeImage uses fallbackSrc when primary src is blank
    const fallbackImgHtml = renderToStaticMarkup(
      createElement(SafeImage, {
        src: "   ",
        fallbackSrc: "https://example.com/thumb.jpg",
        alt: "参考图",
      }),
    );
    assert.match(fallbackImgHtml, /src="https:\/\/example\.com\/thumb\.jpg"/);
  });
});
