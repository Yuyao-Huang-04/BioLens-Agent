import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Part } from "@google/genai";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { POST as chatPOST } from "../app/api/chat/route";
import { POST as identifyPOST } from "../app/api/identify/route";
import { DesktopResultDialog } from "../components/DesktopResultDialog";
import {
  IdentifyingProgressCard,
  IdentifyResultView,
} from "../components/IdentifyResultView";
import {
  AgentTraceInspector,
  PipelineTraceList,
} from "../components/ReasoningTraceView";
import {
  type AgentStreamEvent,
  buildTraceReplayBundle,
  consumeAgentSseStream,
  createInitialLiveStreamState,
  extractStreamingIdentifyPreview,
  reduceLiveStreamState,
  sanitizeTraceValue,
} from "../lib/harness";
import { clearINaturalistCache } from "../lib/inaturalist";
import { AgentIdentifyResponseSchema, type TraceSpan } from "../lib/schema";
import { runExpertChatTurn } from "../lib/use-expert-chat";

const sampleImages = [
  {
    mimeType: "image/jpeg" as const,
    data: Buffer.from("sse-trace-photo").toString("base64"),
  },
];

function sseModelResponse(chunks: Array<{
  parts: Part[];
  finishReason?: string;
  usageMetadata?: {
    promptTokenCount: number;
    candidatesTokenCount: number;
    thoughtsTokenCount?: number;
    totalTokenCount: number;
  };
}>) {
  const payload = chunks
    .map((chunk) => {
      const body = {
        candidates: [
          {
            ...(chunk.finishReason ? { finishReason: chunk.finishReason } : {}),
            content: { role: "model", parts: chunk.parts },
          },
        ],
        ...(chunk.usageMetadata ? { usageMetadata: chunk.usageMetadata } : {}),
      };
      return `data: ${JSON.stringify(body)}\n\n`;
    })
    .join("");
  return new Response(payload, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

describe("Typed SSE Event Stream & OpenTelemetry Trace Spans", () => {
  it("streams run_start -> thought_delta -> tool_call/tool_result -> verifier_check -> self_repair -> final_result for /api/identify", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    clearINaturalistCache();
    process.env.GEMINI_API_KEY = "test-key-sse";
    process.env.MOCK_MODE = "false";

    let llmTurn = 0;
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "generativelanguage.googleapis.com") {
        llmTurn += 1;
        assert.ok(
          url.pathname.includes("streamGenerateContent"),
          `Expected streaming model endpoint, got ${url.pathname}`,
        );
        if (llmTurn === 1) {
          return sseModelResponse([
            { parts: [{ text: "先观察菌盖纹理，", thought: true }] },
            { parts: [{ text: "需要加载真菌规范并核验 iNaturalist。", thought: true }] },
            {
              parts: [
                {
                  functionCall: {
                    name: "read_skill",
                    id: "sse-skill",
                    args: { skill_id: "fungi", reason: "照片疑似野生伞菌" },
                  },
                },
                {
                  functionCall: {
                    name: "verify_inaturalist",
                    id: "sse-inat",
                    args: {
                      query: "Amanita phalloides",
                      category_hint: "fungi",
                      reason: "核验鹅膏分类与分布",
                    },
                  },
                },
              ],
              finishReason: "STOP",
              usageMetadata: {
                promptTokenCount: 200,
                candidatesTokenCount: 40,
                thoughtsTokenCount: 25,
                totalTokenCount: 265,
              },
            },
          ]);
        }
        // Turn 2: fenced JSON streamed in multiple chunks with low confidence & missing fungi disclaimer
        const turn2Json =
          "```json\n" +
          JSON.stringify({
            status: "identified",
            reply_markdown: "疑似鹅膏属真菌。",
            clarification_questions: [],
            identification: {
              category: "fungi",
              common_name: "毒鹅膏",
              scientific_name: "Amanita phalloides",
              confidence: 0.62,
              key_visual_features: ["淡绿色菌盖"],
              risk_notes: "",
            },
          }) +
          "\n```";
        const midpoint = Math.floor(turn2Json.length / 2);
        return sseModelResponse([
          { parts: [{ text: "特征仍不完整，需提示补拍。", thought: true }] },
          { parts: [{ text: turn2Json.slice(0, midpoint) }] },
          {
            parts: [{ text: turn2Json.slice(midpoint) }],
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 480,
              candidatesTokenCount: 95,
              thoughtsTokenCount: 30,
              totalTokenCount: 605,
            },
          },
        ]);
      }

      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa") {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 52135,
                name: "Amanita phalloides",
                rank: "species",
                preferred_common_name: "毒鹅膏",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa/52135") {
        return new Response(
          JSON.stringify({
            results: [{ id: 52135, name: "Amanita phalloides", rank: "species", ancestors: [] }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${req.url}`);
    };

    try {
      const response = await identifyPOST(
        new Request("http://localhost/api/identify", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify({ images: sampleImages }),
        }),
      );

      assert.equal(response.status, 200);
      assert.ok(response.headers.get("content-type")?.includes("text/event-stream"));

      const events: AgentStreamEvent[] = [];
      let liveState = createInitialLiveStreamState();
      await consumeAgentSseStream(response, {
        onEvent: (ev) => {
          events.push(ev);
          liveState = reduceLiveStreamState(liveState, ev);
        },
      });

      const types = events.map((e) => e.type);
      assert.equal(types[0], "run_start");
      assert.ok(types.includes("thought_delta"));
      assert.ok(types.includes("tool_call"));
      assert.ok(types.includes("tool_result"));
      assert.ok(types.filter((t) => t === "answer_delta").length >= 2);
      assert.ok(types.includes("verifier_check"));
      assert.ok(types.includes("self_repair"));
      assert.equal(types.at(-1), "final_result");

      // Check thought deltas and incremental identify answer preview were reduced cleanly
      assert.ok(liveState.thoughtText.includes("先观察菌盖纹理"));
      assert.ok(liveState.thoughtText.includes("特征仍不完整"));
      const streamedPreview = extractStreamingIdentifyPreview(liveState.answerPreview);
      assert.equal(streamedPreview?.commonName, "毒鹅膏");
      assert.equal(streamedPreview?.replyMarkdown, "疑似鹅膏属真菌。");

      // Check verifier & self_repair events recorded concrete stages
      const repairStages = events
        .filter((e): e is Extract<AgentStreamEvent, { type: "self_repair" }> => e.type === "self_repair")
        .map((e) => e.stage);
      assert.ok(repairStages.includes("json_extract"));
      assert.ok(repairStages.includes("confidence_gate"));
      assert.ok(repairStages.includes("fungi_safety_guard"));

      // Validate final payload and OpenTelemetry span hierarchy
      const finalEvent = events.at(-1);
      assert.equal(finalEvent?.type, "final_result");
      if (finalEvent?.type === "final_result" && finalEvent.kind === "identify") {
        const parsed = AgentIdentifyResponseSchema.parse(finalEvent.data);
        assert.equal(parsed.status, "needs_more_info");
        assert.ok(parsed.trace_id?.startsWith("tr_"));
        const spans = parsed.trace_spans ?? [];
        assert.ok(spans.length >= 6);
        const root = spans[0];
        assert.equal(root.kind, "agent");
        assert.equal(root.name, "agent.identify");
        assert.equal(root.parent_span_id, undefined);

        const turn1 = spans.find((s) => s.name === "llm.turn.1");
        assert.ok(turn1);
        assert.equal(turn1.parent_span_id, root.span_id);

        const readSkillSpan = spans.find((s) => s.name === "tool.read_skill");
        const inatSpan = spans.find((s) => s.name === "tool.verify_inaturalist");
        assert.ok(readSkillSpan && inatSpan);
        assert.equal(readSkillSpan.parent_span_id, turn1.span_id);
        assert.equal(inatSpan.parent_span_id, turn1.span_id);
        assert.equal(inatSpan.cache_hit, false);
        assert.ok(spans.some((s) => s.kind === "verifier"));
        assert.ok(spans.some((s) => s.kind === "repair"));
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
      if (originalMock === undefined) delete process.env.MOCK_MODE;
      else process.env.MOCK_MODE = originalMock;
      clearINaturalistCache();
    }
  });

  it("streams /api/chat SSE events including answer_delta and integrates with runExpertChatTurn", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    process.env.GEMINI_API_KEY = "test-key-sse-chat";
    process.env.MOCK_MODE = "false";

    let turn = 0;
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "generativelanguage.googleapis.com") {
        turn += 1;
        if (turn === 1) {
          return sseModelResponse([
            { parts: [{ text: "用户询问保护级别，先查保护名录。", thought: true }] },
            {
              parts: [
                {
                  functionCall: {
                    name: "lookup_conservation",
                    id: "chat-c1",
                    args: {
                      scientific_name: "Ginkgo biloba",
                      category: "plant",
                      reason: "查询银杏保护等级",
                    },
                  },
                },
              ],
              finishReason: "STOP",
            },
          ]);
        }
        return sseModelResponse([
          { parts: [{ text: "野生银杏属于" }] },
          { parts: [{ text: "**国家一级**重点保护野生植物。" }], finishReason: "STOP" },
        ]);
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    };

    try {
      const seenTypes: string[] = [];
      const answerChunks: string[] = [];
      const controller = new AbortController();

      const outcome = await runExpertChatTurn({
        text: "银杏是国家几级保护？",
        photos: [],
        previousMessages: [],
        result: null,
        signal: controller.signal,
        getAbortReason: () => null,
        onOptimisticHistory: () => {},
        onStreamEvent: (ev) => {
          seenTypes.push(ev.type);
          if (ev.type === "answer_delta") answerChunks.push(ev.delta);
        },
        fetchImpl: async (url, init) =>
          chatPOST(new Request(`http://localhost${String(url)}`, init)),
      });

      assert.equal(outcome.kind, "success");
      assert.ok(seenTypes.includes("run_start"));
      assert.ok(seenTypes.includes("tool_call"));
      assert.ok(seenTypes.includes("tool_result"));
      assert.ok(seenTypes.includes("answer_delta"));
      assert.ok(seenTypes.includes("final_result"));
      assert.equal(answerChunks.join(""), "野生银杏属于**国家一级**重点保护野生植物。");

      if (outcome.kind === "success") {
        const assistant = outcome.history.at(-1)!;
        assert.ok(assistant.trace_id?.startsWith("tr_"));
        assert.ok((assistant.trace_spans?.length ?? 0) >= 3);
        assert.ok(assistant.trace_spans?.some((s) => s.name === "tool.lookup_conservation"));
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
      if (originalMock === undefined) delete process.env.MOCK_MODE;
      else process.env.MOCK_MODE = originalMock;
    }
  });

  it("streams structured SSE events and OTel spans in MOCK_MODE too", async () => {
    const originalMock = process.env.MOCK_MODE;
    process.env.MOCK_MODE = "true";
    try {
      const res = await identifyPOST(
        new Request("http://localhost/api/identify?stream=1", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ images: sampleImages, mockScenario: "identified" }),
        }),
      );
      assert.equal(res.status, 200);
      assert.ok(res.headers.get("content-type")?.includes("text/event-stream"));

      const events: AgentStreamEvent[] = [];
      await consumeAgentSseStream(res, { onEvent: (e) => events.push(e) });
      assert.equal(events[0]?.type, "run_start");
      assert.ok(events.some((e) => e.type === "tool_call"));
      assert.ok(
        events.filter((e) => e.type === "answer_delta").length >= 3,
        "MOCK_MODE identify should stream multiple answer_delta chunks",
      );
      assert.ok(events.some((e) => e.type === "verifier_check"));
      const finalEvent = events.at(-1);
      assert.equal(finalEvent?.type, "final_result");
      if (finalEvent?.type === "final_result" && finalEvent.kind === "identify") {
        assert.ok((finalEvent.data.trace_spans?.length ?? 0) >= 6);
        assert.ok(finalEvent.data.trace_spans?.some((s) => s.cache_hit === true));
      }
    } finally {
      if (originalMock === undefined) delete process.env.MOCK_MODE;
      else process.env.MOCK_MODE = originalMock;
    }
  });
});

describe("Trace Sanitization, Replay Bundle & Waterfall Inspector UI", () => {
  it("sanitizes base64 blobs and builds standardized biolens.trace.v1 replay bundles", () => {
    const cleaned = sanitizeTraceValue({
      image: "data:image/jpeg;base64,AAAA1234",
      instructions: "x".repeat(500),
      nested: { query: "Ginkgo biloba" },
    }) as Record<string, unknown>;
    assert.match(String(cleaned.image), /base64 omitted/);
    assert.match(String(cleaned.instructions), /Skill instructions/);

    const bundle = buildTraceReplayBundle({
      traceId: "tr_demo1234",
      model: "gemma-4-31b-it",
      spans: [],
      pipelineTrace: [],
    });
    assert.equal(bundle.schema_version, "biolens.trace.v1");
    assert.equal(bundle.trace_id, "tr_demo1234");
  });

  it("renders Agent Execution Waterfall with trace_id, cache pill, Replay export and live SSE progress without cancel button", () => {
    const spans: TraceSpan[] = [
      {
        trace_id: "tr_waterfall01",
        span_id: "sp_root",
        name: "agent.identify",
        kind: "agent",
        status: "ok",
        started_at: "2026-12-08T00:00:00.000Z",
        start_offset_ms: 0,
        duration_ms: 900,
        detail: "完整闭环执行",
      },
      {
        trace_id: "tr_waterfall01",
        span_id: "sp_turn1",
        parent_span_id: "sp_root",
        name: "llm.turn.1",
        kind: "llm",
        status: "ok",
        started_at: "2026-12-08T00:00:00.010Z",
        start_offset_ms: 10,
        duration_ms: 300,
        round: 1,
        detail: "并发工具调度",
      },
      {
        trace_id: "tr_waterfall01",
        span_id: "sp_tool1",
        parent_span_id: "sp_turn1",
        name: "tool.verify_inaturalist",
        kind: "tool",
        status: "ok",
        started_at: "2026-12-08T00:00:00.310Z",
        start_offset_ms: 310,
        duration_ms: 180,
        round: 1,
        cache_hit: true,
        detail: "命中缓存",
        input: { query: "Ginkgo biloba" },
        output: { verified: true },
      },
    ];

    const waterfallHtml = renderToStaticMarkup(
      createElement(AgentTraceInspector, {
        spans,
        trace: [],
        traceId: "tr_waterfall01",
      }),
    );
    assert.ok(waterfallHtml.includes("tr_waterfall01"));
    assert.ok(waterfallHtml.includes("Replay JSON"));
    assert.ok(waterfallHtml.includes("CACHE"));
    assert.ok(waterfallHtml.includes("tool.verify_inaturalist"));
    assert.ok(waterfallHtml.includes("瀑布图"));

    // Legacy fallback works when spans are absent (historical IndexedDB records)
    const legacyHtml = renderToStaticMarkup(
      createElement(PipelineTraceList, {
        trace: [
          {
            step: "inaturalist_verify",
            status: "ok",
            duration_ms: 120,
            detail: "历史记录链路",
          },
        ],
      }),
    );
    assert.ok(legacyHtml.includes("历史记录链路"));

    // Live SSE progress card renders live tool activity without introducing any cancel button
    let live = createInitialLiveStreamState();
    live = reduceLiveStreamState(live, {
      type: "run_start",
      trace_id: "tr_live99",
      profile: "identify",
      model: "gemma-4-31b-it",
      started_at: "2026-12-08T00:00:00.000Z",
      allowed_tools: ["read_skill", "verify_inaturalist"],
      skill_count: 4,
    });
    live = reduceLiveStreamState(live, {
      type: "tool_call",
      trace_id: "tr_live99",
      span_id: "sp_t1",
      round: 1,
      tool: "verify_inaturalist",
      input: { query: "Ginkgo biloba" },
      started_at: "2026-12-08T00:00:00.100Z",
      start_offset_ms: 100,
    });
    live = reduceLiveStreamState(live, {
      type: "thought_delta",
      trace_id: "tr_live99",
      span_id: "sp_llm1",
      round: 1,
      delta: "正在比对扇形叶片特征…",
    });

    const progressHtml = renderToStaticMarkup(
      createElement(IdentifyingProgressCard, { compact: true, liveStream: live }),
    );
    assert.ok(progressHtml.includes("tr_live99"));
    assert.ok(progressHtml.includes("verify_inaturalist"));
    assert.ok(progressHtml.includes("正在比对扇形叶片特征"));
    assert.ok(!progressHtml.includes("取消"));
  });

  it("incrementally parses incomplete streaming identify JSON and renders live monograph body without raw JSON braces", () => {
    const partialJson =
      '{"status":"identified","reply_markdown":"龟背竹简介","identification":{"category":"plant","common_name":"龟背竹","scientific_name":"Monstera deliciosa","confidence":0.94,"plant_profile":{"tags":[{"label":"原产地","value":"中美洲"},{"label":"毒性","value":"有毒"},{"label":"叶形","value":"深裂具窗孔"}],"appearance":"阔叶舒展，天然窗孔错落其间——浓绿相衬","sections":[{"title":"辨识要点","paragraph":"","points":["心形阔卵状厚革质叶片","叶缘羽状深裂并带闭合椭圆形窗';

    const preview = extractStreamingIdentifyPreview(partialJson);
    assert.ok(preview);
    assert.equal(preview.hasVisibleBody, true);
    assert.equal(preview.commonName, "龟背竹");
    assert.equal(preview.scientificName, "Monstera deliciosa");
    assert.equal(preview.confidence, 0.94);
    // Forbidden safety/toxicity label is excluded even during streaming
    assert.deepEqual(preview.tags, [
      { label: "原产地", value: "中美洲" },
      { label: "叶形", value: "深裂具窗孔" },
    ]);
    assert.equal(preview.sections.length, 1);
    assert.equal(
      preview.sections[0].points[1],
      "叶缘羽状深裂并带闭合椭圆形窗",
    );

    let liveIdentify = createInitialLiveStreamState();
    liveIdentify = reduceLiveStreamState(liveIdentify, {
      type: "answer_delta",
      trace_id: "tr_stream_body",
      span_id: "sp_final",
      round: 2,
      delta: partialJson,
    });

    const desktopHtml = renderToStaticMarkup(
      createElement(DesktopResultDialog, {
        result: null,
        isIdentifying: true,
        liveIdentifyStream: liveIdentify,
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
    assert.ok(desktopHtml.includes("正在流式生成标本正文"));
    assert.ok(desktopHtml.includes("龟背竹"));
    assert.ok(desktopHtml.includes("Monstera deliciosa"));
    assert.ok(desktopHtml.includes("叶缘羽状深裂并带闭合椭圆形窗"));
    assert.ok(desktopHtml.includes("取消识别"));
    assert.ok(!desktopHtml.includes('{"status"'));

    const mobileHtml = renderToStaticMarkup(
      createElement(IdentifyResultView, {
        result: null,
        isIdentifying: true,
        liveStream: liveIdentify,
        errorMessage: null,
        isSaved: false,
        onSaveToGuide() {},
        onExportMarkdown() {},
        onStartFollowupCapture() {},
        onRetryIdentify() {},
      }),
    );
    assert.ok(mobileHtml.includes("正在流式生成标本正文"));
    assert.ok(mobileHtml.includes("叶缘羽状深裂并带闭合椭圆形窗"));
    assert.ok(!mobileHtml.includes('{"status"'));
  });
});
