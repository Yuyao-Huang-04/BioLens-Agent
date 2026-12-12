import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ThinkingLevel } from "@google/genai";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GET as healthGet } from "../app/api/health/route";
import { POST as identifyPost } from "../app/api/identify/route";
import { POST as chatPost } from "../app/api/chat/route";
import { DesktopLeftAuxPanel } from "../components/DesktopLeftAuxPanel";
import { DesktopResultDialog } from "../components/DesktopResultDialog";
import { ExpertChatPanel } from "../components/ExpertChatPanel";
import { IdentifyResultView } from "../components/IdentifyResultView";
import { ModelSelector } from "../components/ModelSelector";
import {
  computeChatContextUsage,
  formatTokenCount,
} from "../lib/context-window";
import { toSdkThinkingLevel } from "../lib/harness/model-client";
import {
  clampThinkingLevel,
  DEFAULT_SELECTABLE_MODEL_IDS,
  extractRecordedModelMetadata,
  formatModelPricePair,
  getSelectableModels,
  isAllowedModelId,
  resolveModelSpec,
} from "../lib/model-spec";
import { runExpertChatTurn } from "../lib/use-expert-chat";

const SAMPLE_TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("Model catalog, pricing, and thinking-level clamping", () => {
  it("exposes exactly the 10 verified models and excludes deprecated gemini-4-argon", () => {
    const models = getSelectableModels();
    assert.equal(models.length, 10);
    assert.deepEqual(
      models.map((m) => m.id),
      [...DEFAULT_SELECTABLE_MODEL_IDS],
    );
    assert.equal(isAllowedModelId("gemini-4-argon"), false);
    assert.equal(isAllowedModelId("gemini-4-neon"), true);
    assert.equal(isAllowedModelId("gemma-4-26b-a4b-it"), true);
  });

  it("assigns accurate context windows, pricing, and 1M/256K labels across all 10 models", () => {
    assert.equal(formatTokenCount(262_144), "256K");
    assert.equal(formatTokenCount(1_048_576), "1M");

    const gemma31 = resolveModelSpec("gemma-4-31b-it", {
      allowEnvOverrides: false,
    });
    assert.equal(gemma31.contextWindow, 262_144);
    assert.equal(formatModelPricePair(gemma31.pricing), "免费");
    assert.equal(gemma31.pricing.freeTier, true);

    const flash36 = resolveModelSpec("gemini-3.6-flash", {
      allowEnvOverrides: false,
    });
    assert.equal(flash36.contextWindow, 1_048_576);
    assert.equal(formatModelPricePair(flash36.pricing), "$0.75 / $3.75");
    assert.ok(flash36.pricing.promoNote?.includes("2026/12/31"));

    const neon = resolveModelSpec("gemini-4-neon", { allowEnvOverrides: false });
    assert.equal(neon.contextWindow, 1_048_576);
    assert.equal(formatModelPricePair(neon.pricing), "$3 / $15");
    assert.equal(neon.pricing.freeTier, false);

    const carbon = resolveModelSpec("gemini-4-carbon", {
      allowEnvOverrides: false,
    });
    assert.equal(carbon.contextWindow, 1_048_576);
    assert.equal(formatModelPricePair(carbon.pricing), "$4 / $20");
    assert.equal(carbon.pricing.freeTier, false);
  });

  it("clamps incompatible thinking levels safely to prevent API 400 errors", () => {
    // Models whose minimum level is LOW must clamp MINIMAL -> LOW
    for (const id of [
      "gemini-3.8-flash",
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-4-carbon",
    ]) {
      const spec = resolveModelSpec(id, {
        allowEnvOverrides: false,
        thinkingLevel: "MINIMAL",
      });
      assert.equal(spec.thinkingLevel, "LOW", `${id} should clamp MINIMAL -> LOW`);
    }

    // Only Hydrogen and Neon support XHIGH; Carbon/3.x/Gemma clamp XHIGH -> HIGH
    assert.equal(
      resolveModelSpec("gemini-4-neon", {
        allowEnvOverrides: false,
        thinkingLevel: "XHIGH",
      }).thinkingLevel,
      "XHIGH",
    );
    assert.equal(
      resolveModelSpec("gemini-4-hydrogen", {
        allowEnvOverrides: false,
        thinkingLevel: "XHIGH",
      }).thinkingLevel,
      "XHIGH",
    );
    assert.equal(
      resolveModelSpec("gemini-4-carbon", {
        allowEnvOverrides: false,
        thinkingLevel: "XHIGH",
      }).thinkingLevel,
      "HIGH",
    );
    assert.equal(
      resolveModelSpec("gemma-4-31b-it", {
        allowEnvOverrides: false,
        thinkingLevel: "XHIGH",
      }).thinkingLevel,
      "HIGH",
    );
    // Gemma 4 only supports binary MINIMAL / HIGH (LOW -> MINIMAL, MEDIUM -> HIGH)
    assert.deepEqual(
      resolveModelSpec("gemma-4-31b-it", { allowEnvOverrides: false })
        .supportedThinkingLevels,
      ["MINIMAL", "HIGH"],
    );
    assert.deepEqual(
      resolveModelSpec("gemma-4-26b-a4b-it", { allowEnvOverrides: false })
        .supportedThinkingLevels,
      ["MINIMAL", "HIGH"],
    );
    assert.equal(
      resolveModelSpec("gemma-4-31b-it", {
        allowEnvOverrides: false,
        thinkingLevel: "LOW",
      }).thinkingLevel,
      "MINIMAL",
    );
    assert.equal(
      resolveModelSpec("gemma-4-26b-a4b-it", {
        allowEnvOverrides: false,
        thinkingLevel: "MEDIUM",
      }).thinkingLevel,
      "HIGH",
    );

    assert.equal(
      clampThinkingLevel("MINIMAL", ["LOW", "MEDIUM", "HIGH"], "LOW"),
      "LOW",
    );
    assert.equal(toSdkThinkingLevel("XHIGH"), ThinkingLevel.XHIGH);
    assert.equal(toSdkThinkingLevel("MINIMAL"), ThinkingLevel.MINIMAL);
  });

  it("updates chat context window dynamically when switching models even with existing usage", () => {
    const usage = computeChatContextUsage({
      latestChatUsage: {
        prompt_tokens: 1200,
        candidates_tokens: 300,
        thoughts_tokens: 200,
        total_tokens: 1700,
        context_window: 262_144,
        estimated: false,
      },
      result: null,
      messages: [],
      draftInput: "",
      contextWindow: 1_048_576,
    });
    assert.equal(usage.context_window, 1_048_576);
    assert.equal(usage.total_tokens, 1700);
  });
});

describe("API routes model & thinkingLevel integration", () => {
  it("exposes selectable models, pricing, and supportedThinkingLevels on /api/health", async () => {
    const res = await healthGet();
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      model: string;
      thinkingLevel: string;
      models: Array<{ id: string; pricing: { inputPerMillionUsd: number } }>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.models.length, 10);
    assert.ok(body.models.some((m) => m.id === "gemini-4-neon"));
    assert.ok(!body.models.some((m) => m.id === "gemini-4-argon"));
  });

  it("handles allowed model + clamped thinkingLevel and rejects unsupported models on /api/identify & /api/chat", async () => {
    const prevMock = process.env.MOCK_MODE;
    process.env.MOCK_MODE = "true";
    try {
      // Allowed model with MINIMAL requested for gemini-4-neon -> clamped to LOW, 1M window
      const identifyRes = await identifyPost(
        new Request("http://localhost/api/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            images: [{ mimeType: "image/png", data: SAMPLE_TINY_PNG_BASE64 }],
            model: "gemini-4-neon",
            thinkingLevel: "MINIMAL",
          }),
        }),
      );
      assert.equal(identifyRes.status, 200);
      const identifyData = (await identifyRes.json()) as {
        model?: string;
        thinking_level?: string;
        usage?: { context_window: number };
        trace_spans?: Array<{ attributes?: Record<string, unknown> }>;
      };
      assert.equal(identifyData.model, "gemini-4-neon");
      assert.equal(identifyData.thinking_level, "LOW");
      assert.equal(identifyData.usage?.context_window, 1_048_576);
      assert.equal(identifyData.trace_spans?.[0]?.attributes?.model, "gemini-4-neon");
      assert.equal(identifyData.trace_spans?.[0]?.attributes?.thinking_level, "LOW");

      // Disallowed / deprecated model rejected with HTTP 400 UNSUPPORTED_MODEL
      const rejectedIdentify = await identifyPost(
        new Request("http://localhost/api/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            images: [{ mimeType: "image/png", data: SAMPLE_TINY_PNG_BASE64 }],
            model: "gemini-4-argon",
          }),
        }),
      );
      assert.equal(rejectedIdentify.status, 400);
      const rejectedBody = (await rejectedIdentify.json()) as { code: string };
      assert.equal(rejectedBody.code, "UNSUPPORTED_MODEL");

      // Chat route with gemini-4-hydrogen + XHIGH
      const chatRes = await chatPost(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: [{ role: "user", content: "这种植物耐阴吗？" }],
            model: "gemini-4-hydrogen",
            thinkingLevel: "XHIGH",
          }),
        }),
      );
      assert.equal(chatRes.status, 200);
      const chatData = (await chatRes.json()) as {
        model?: string;
        thinking_level?: string;
        usage?: { context_window: number };
        trace_spans?: Array<{ attributes?: Record<string, unknown> }>;
      };
      assert.equal(chatData.model, "gemini-4-hydrogen");
      assert.equal(chatData.thinking_level, "XHIGH");
      assert.equal(chatData.usage?.context_window, 1_048_576);
      assert.equal(chatData.trace_spans?.[0]?.attributes?.model, "gemini-4-hydrogen");
      assert.equal(chatData.trace_spans?.[0]?.attributes?.thinking_level, "XHIGH");

      // Disallowed model on /api/chat
      const rejectedChat = await chatPost(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: [{ role: "user", content: "测试" }],
            model: "gemini-4-argon",
          }),
        }),
      );
      assert.equal(rejectedChat.status, 400);
    } finally {
      if (prevMock === undefined) delete process.env.MOCK_MODE;
      else process.env.MOCK_MODE = prevMock;
    }
  });
});

describe("Frontend ModelSelector and dynamic model copy", () => {
  it("renders all 10 models, prices, and only supported thinking levels per model", () => {
    const models = getSelectableModels();
    const html = renderToStaticMarkup(
      createElement(ModelSelector, {
        models,
        selectedModelId: "gemini-4-neon",
        thinkingLevel: "HIGH",
        defaultModelId: "gemma-4-31b-it",
        defaultOpen: true,
        onSelectModel() {},
        onSelectThinkingLevel() {},
      }),
    );

    assert.ok(html.includes("Gemini 4 Neon"));
    assert.ok(html.includes("Gemma 4 31B"));
    assert.ok(html.includes("Gemma 4 26B MoE"));
    assert.ok(html.includes("Gemini 3.8 Flash"));
    assert.ok(html.includes("Gemini 4 Carbon"));
    assert.ok(!html.includes("gemini-4-argon"));
    assert.ok(html.includes("免费"));
    assert.ok(html.includes("$0.75 / $3.75"));
    assert.ok(html.includes("$3 / $15"));
    assert.ok(html.includes("$4 / $20"));
    assert.ok(html.includes("仅付费层"));
    assert.ok(html.includes("思考深度"));

    // Extract the radiogroup block to verify unsupported thinking levels are omitted entirely
    const radioGroupMatch = /role="radiogroup"[\s\S]*?<\/div>/.exec(html);
    assert.ok(radioGroupMatch, "expected thinking radiogroup in markup");
    const radioHtml = radioGroupMatch[0];
    assert.ok(radioHtml.includes("LOW"));
    assert.ok(radioHtml.includes("MEDIUM"));
    assert.ok(radioHtml.includes("HIGH"));
    assert.ok(radioHtml.includes("XHIGH"));
    assert.ok(!radioHtml.includes("MINIMAL"), "MINIMAL should be omitted for gemini-4-neon");

    // Carbon supports only LOW / MEDIUM / HIGH (no MINIMAL and no XHIGH)
    const carbonHtml = renderToStaticMarkup(
      createElement(ModelSelector, {
        models,
        selectedModelId: "gemini-4-carbon",
        thinkingLevel: "MEDIUM",
        defaultModelId: "gemma-4-31b-it",
        defaultOpen: true,
        onSelectModel() {},
        onSelectThinkingLevel() {},
      }),
    );
    const carbonRadio = /role="radiogroup"[\s\S]*?<\/div>/.exec(carbonHtml)?.[0] ?? "";
    assert.ok(carbonRadio.includes("LOW"));
    assert.ok(carbonRadio.includes("MEDIUM"));
    assert.ok(carbonRadio.includes("HIGH"));
    assert.ok(!carbonRadio.includes("MINIMAL"));
    assert.ok(!carbonRadio.includes("XHIGH"));

    // Gemma 4 supports only MINIMAL and HIGH (no LOW / MEDIUM / XHIGH)
    const gemmaHtml = renderToStaticMarkup(
      createElement(ModelSelector, {
        models,
        selectedModelId: "gemma-4-31b-it",
        thinkingLevel: "MINIMAL",
        defaultModelId: "gemma-4-31b-it",
        defaultOpen: true,
        onSelectModel() {},
        onSelectThinkingLevel() {},
      }),
    );
    const gemmaRadio = /role="radiogroup"[\s\S]*?<\/div>/.exec(gemmaHtml)?.[0] ?? "";
    assert.ok(gemmaRadio.includes("MINIMAL"));
    assert.ok(gemmaRadio.includes("HIGH"));
    assert.ok(!gemmaRadio.includes("LOW"));
    assert.ok(!gemmaRadio.includes("MEDIUM"));
    assert.ok(!gemmaRadio.includes("XHIGH"));
    assert.ok(gemmaHtml.includes("MINIMAL / HIGH"));
  });

  it("reflects selected model display name across intro, empty result, and chat panels", () => {
    const auxHtml = renderToStaticMarkup(
      createElement(DesktopLeftAuxPanel, {
        result: null,
        isIdentifying: false,
        modelName: "gemini-4-neon",
        recentEntries: [],
        onOpenRecentEntry() {},
      }),
    );
    assert.ok(auxHtml.includes("Gemini 4 Neon 深度形态推理"));

    const resultHtml = renderToStaticMarkup(
      createElement(IdentifyResultView, {
        result: null,
        isIdentifying: false,
        errorMessage: null,
        isSaved: false,
        modelName: "gemini-4-carbon",
        onSaveToGuide() {},
        onExportMarkdown() {},
        onStartFollowupCapture() {},
        onRetryIdentify() {},
      }),
    );
    assert.ok(resultHtml.includes("Gemini 4 Carbon 深度形态推理"));

    const chatHtml = renderToStaticMarkup(
      createElement(ExpertChatPanel, {
        result: null,
        modelName: "gemini-3.8-flash",
        thinkingLevel: "MEDIUM",
        contextWindow: 1_048_576,
        messages: [],
        onMessagesChange() {},
      }),
    );
    assert.ok(chatHtml.includes("Gemini 3.8 Flash 将结合当前档案为您解答"));
    assert.ok(chatHtml.includes("0 / 1M"));
  });

  it("forwards selected model and thinkingLevel in runExpertChatTurn requests", async () => {
    const captured: { body: Record<string, unknown> | null } = { body: null };
    const outcome = await runExpertChatTurn({
      text: "请问它喜阳还是耐阴？",
      photos: [],
      previousMessages: [],
      result: null,
      model: "gemini-4-hydrogen",
      thinkingLevel: "HIGH",
      signal: new AbortController().signal,
      getAbortReason: () => null,
      onOptimisticHistory() {},
      fetchImpl: async (_input, init) => {
        captured.body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        return new Response(
          JSON.stringify({
            reply_markdown: "它偏好明亮散射光。",
            pipeline_trace: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    assert.equal(outcome.kind, "success");
    assert.equal(captured.body?.model, "gemini-4-hydrogen");
    assert.equal(captured.body?.thinkingLevel, "HIGH");
    assert.equal(outcome.history.at(-1)?.model, "gemini-4-hydrogen");
    assert.equal(outcome.history.at(-1)?.thinking_level, "HIGH");
  });

  it("displays the saved record's historical model instead of the currently selected model", () => {
    // 1. Explicit top-level model & thinking_level recorded on result
    const explicitMeta = extractRecordedModelMetadata({
      model: "gemini-3.6-flash",
      thinking_level: "MEDIUM",
    });
    assert.equal(explicitMeta.model, "gemini-3.6-flash");
    assert.equal(explicitMeta.thinkingLevel, "MEDIUM");

    // 2. Older record with model only inside trace_spans attributes
    const spanOnlyMeta = extractRecordedModelMetadata({
      trace_spans: [
        { attributes: { model: "gemma-4-26b-a4b-it", thinking_level: "HIGH" } },
      ],
    });
    assert.equal(spanOnlyMeta.model, "gemma-4-26b-a4b-it");
    assert.equal(spanOnlyMeta.thinkingLevel, "HIGH");

    // 3. Legacy record without model/trace_spans falls back to default gemma-4-31b-it (never active selector)
    const legacyMeta = extractRecordedModelMetadata({});
    assert.equal(legacyMeta.model, "gemma-4-31b-it");
    assert.equal(legacyMeta.thinkingLevel, undefined);

    // 4. DesktopResultDialog shows the historical record's model in its header while keeping
    //    the active selector's context window (1M) for follow-up chat composer
    const savedResult = {
      status: "identified" as const,
      reply_markdown: "历史识别正文",
      clarification_questions: [],
      pipeline_trace: [],
      model: "gemini-3.6-flash",
      thinking_level: "MINIMAL" as const,
      identification: {
        category: "other" as const,
        common_name: "银杏",
        scientific_name: "Ginkgo biloba",
        taxonomy: { family: "银杏科", genus: "银杏属" },
        confidence: 0.96,
        key_visual_features: ["扇形叶片"],
        habitat_and_care: "喜光。",
        verification: { source: "unverified" as const },
      },
    };
    const dialogHtml = renderToStaticMarkup(
      createElement(DesktopResultDialog, {
        result: savedResult,
        isIdentifying: false,
        errorMessage: null,
        isSaved: true,
        modelName: "gemini-4-neon",
        thinkingLevel: "XHIGH",
        contextWindow: 1_048_576,
        reportModelName: "gemini-3.6-flash",
        reportThinkingLevel: "MINIMAL",
        messages: [],
        onMessagesChange() {},
        onSaveToGuide() {},
        onExportMarkdown() {},
        onStartFollowupCapture() {},
        onRetryIdentify() {},
      }),
    );

    assert.ok(dialogHtml.includes("gemini-3.6-flash"));
    assert.ok(dialogHtml.includes("Gemini 3.6 Flash 视觉识别"));
    assert.ok(dialogHtml.includes("极速"));
    assert.ok(!dialogHtml.includes(">gemini-4-neon<"));
    assert.ok(!dialogHtml.includes(">极限<"));
  });
});
