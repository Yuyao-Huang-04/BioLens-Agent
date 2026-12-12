import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Part } from "@google/genai";
import { POST as chatPOST } from "../app/api/chat/route";
import { POST as identifyPOST } from "../app/api/identify/route";
import {
  type AgentStreamEvent,
  buildHarnessSystemInstruction,
  compactChatHistoryForContextWindow,
  consumeAgentSseStream,
  CONTEXT_COMPACTION_TRIGGER_RATIO,
  GenAIServiceError,
  MAX_CHAT_TOOL_ROUNDS,
  MAX_IDENTIFY_TOOL_ROUNDS,
  runAgentLoop,
  TOOL_PROFILES,
  TraceCollector,
} from "../lib/harness";
import type { ChatMessage, IdentifyImageInput, TraceSpan } from "../lib/schema";
import { listSkillMetadata } from "../lib/skills";

const sampleImages: IdentifyImageInput[] = [
  {
    mimeType: "image/jpeg",
    data: Buffer.from("guardrail-test-photo").toString("base64"),
  },
];

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function modelTurn(parts: Part[], promptTokens = 120, outTokens = 30) {
  return {
    candidates: [{ finishReason: "STOP", content: { role: "model", parts } }],
    usageMetadata: {
      promptTokenCount: promptTokens,
      candidatesTokenCount: outTokens,
      totalTokenCount: promptTokens + outTokens,
    },
  };
}

describe("System Prompt Single-Source-of-Truth Round Budget", () => {
  it("keeps Skill catalog prompt and Tool Profile round limits consistent with no legacy 3-round contradiction", () => {
    const catalog = listSkillMetadata();

    const identifyPrompt = buildHarnessSystemInstruction(
      catalog,
      TOOL_PROFILES.identify,
    );
    assert.ok(identifyPrompt.includes(`最多 ${MAX_IDENTIFY_TOOL_ROUNDS} 轮`));
    assert.ok(identifyPrompt.includes(`最多进行 ${MAX_IDENTIFY_TOOL_ROUNDS} 轮工具交互`));
    assert.ok(!identifyPrompt.includes("最多进行 3 轮"));

    const chatPrompt = buildHarnessSystemInstruction(catalog, TOOL_PROFILES.chat);
    assert.ok(chatPrompt.includes(`最多 ${MAX_CHAT_TOOL_ROUNDS} 轮`));
    assert.ok(chatPrompt.includes(`最多进行 ${MAX_CHAT_TOOL_ROUNDS} 轮工具交互`));
    assert.ok(!chatPrompt.includes("最多进行 3 轮"));
    assert.ok(!chatPrompt.includes(`最多进行 ${MAX_IDENTIFY_TOOL_ROUNDS} 轮`));
  });
});

describe("Error Path Span Closing (LLM failures & Safety blocks)", () => {
  it("closes both llm.turn.1 and root agent.identify spans with error_code and emits trace_id on SSE error", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    process.env.GEMINI_API_KEY = "test-key-err-span";
    process.env.MOCK_MODE = "false";

    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "generativelanguage.googleapis.com") {
        return jsonResponse(
          { error: { code: 401, message: "API key not valid." } },
          401,
        );
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    };

    try {
      const res = await identifyPOST(
        new Request("http://localhost/api/identify", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify({ images: sampleImages }),
        }),
      );
      assert.equal(res.status, 200);

      const events: AgentStreamEvent[] = [];
      await consumeAgentSseStream(res, { onEvent: (ev) => events.push(ev) });

      const spans = events
        .filter((e): e is Extract<AgentStreamEvent, { type: "span" }> => e.type === "span")
        .map((e) => e.span);

      const turn1 = spans.find((s) => s.name === "llm.turn.1");
      assert.ok(turn1, "llm.turn.1 span should be closed and emitted on LLM failure");
      assert.equal(turn1.status, "error");
      assert.equal(turn1.error_code, "INVALID_API_KEY");

      const rootSpan = spans.find((s) => s.name === "agent.identify");
      assert.ok(rootSpan, "root agent.identify span should be closed and emitted on error");
      assert.equal(rootSpan.status, "error");
      assert.equal(rootSpan.error_code, "INVALID_API_KEY");

      const errorEvent = events.find(
        (e): e is Extract<AgentStreamEvent, { type: "error" }> => e.type === "error",
      );
      assert.ok(errorEvent);
      assert.equal(errorEvent.code, "INVALID_API_KEY");
      assert.equal(errorEvent.http_status, 401);
      assert.equal(errorEvent.trace_id, rootSpan.trace_id);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
      if (originalMock === undefined) delete process.env.MOCK_MODE;
      else process.env.MOCK_MODE = originalMock;
    }
  });

  it("closes llm.turn.1 and root agent.chat spans on prompt safety block", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    process.env.GEMINI_API_KEY = "test-key-safety-span";
    process.env.MOCK_MODE = "false";

    globalThis.fetch = async () =>
      jsonResponse({
        promptFeedback: { blockReason: "SAFETY" },
      });

    try {
      const collector = new TraceCollector({ name: "agent.chat.test" });
      await assert.rejects(
        () =>
          runAgentLoop({
            initialContents: [{ role: "user", parts: [{ text: "test" }] }],
            profile: "chat",
            traceCollector: collector,
          }),
        (err: unknown) =>
          err instanceof GenAIServiceError && err.code === "CONTENT_BLOCKED",
      );

      const turnSpan = collector.getSpans().find((s) => s.name === "llm.turn.1");
      assert.ok(turnSpan, "llm.turn.1 must close even when assertResponseAllowed throws");
      assert.equal(turnSpan.status, "error");
      assert.equal(turnSpan.error_code, "CONTENT_BLOCKED");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
      if (originalMock === undefined) delete process.env.MOCK_MODE;
      else process.env.MOCK_MODE = originalMock;
    }
  });
});

describe("Run Budget Circuit Breakers (Token & Wall-Clock)", () => {
  it("soft-closes tools early when cumulative tokens reach maxTotalTokens", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key-token-budget";

    const modes: Array<string | undefined> = [];
    const replies: Part[][] = [
      [
        {
          functionCall: {
            name: "read_skill",
            id: "c1",
            args: { skill_id: "plant", reason: "读取植物规范" },
          },
        },
      ],
      [{ text: "已按预算收口并给出最终结论。" }],
    ];

    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const body = (await req.json()) as {
        toolConfig?: { functionCallingConfig?: { mode?: string } };
      };
      const turnIdx = modes.length;
      modes.push(body.toolConfig?.functionCallingConfig?.mode);
      // Turn 1 consumes 350 tokens, crossing our 300-token soft ceiling
      return jsonResponse(modelTurn(replies[turnIdx], 280, 70));
    };

    try {
      const result = await runAgentLoop({
        initialContents: [{ role: "user", parts: [{ text: "识别植物" }] }],
        profile: "identify",
        maxTotalTokens: 300,
      });

      assert.deepEqual(modes, ["AUTO", "NONE"]);
      assert.equal(result.answerText, "已按预算收口并给出最终结论。");
      assert.ok(
        result.pipelineTrace.some(
          (step) => step.step === "run_budget" && step.status === "degraded",
        ),
      );
      const budgetSpan = result.traceSpans.find(
        (s) => s.name === "guardrail.run_budget",
      );
      assert.ok(budgetSpan);
      assert.equal(budgetSpan.kind, "guardrail");
      assert.equal(budgetSpan.error_code, "TOKEN_BUDGET_SOFT_LIMIT");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
    }
  });

  it("soft-closes tools early when elapsed runtime crosses softWallTimeMs", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key-wall-soft";

    const modes: Array<string | undefined> = [];
    const replies: Part[][] = [
      [
        {
          functionCall: {
            name: "read_skill",
            id: "c-wall",
            args: { skill_id: "insect", reason: "读取昆虫规范" },
          },
        },
      ],
      [{ text: "耗时接近预算上限，已完成收口回答。" }],
    ];

    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const body = (await req.json()) as {
        toolConfig?: { functionCallingConfig?: { mode?: string } };
      };
      const turnIdx = modes.length;
      modes.push(body.toolConfig?.functionCallingConfig?.mode);
      if (turnIdx === 0) {
        await new Promise((r) => setTimeout(r, 35));
      }
      return jsonResponse(modelTurn(replies[turnIdx], 100, 20));
    };

    try {
      const result = await runAgentLoop({
        initialContents: [{ role: "user", parts: [{ text: "识别昆虫" }] }],
        profile: "identify",
        softWallTimeMs: 20,
        maxWallTimeMs: 2_000,
      });

      assert.deepEqual(modes, ["AUTO", "NONE"]);
      const budgetSpan = result.traceSpans.find(
        (s) => s.name === "guardrail.run_budget",
      );
      assert.ok(budgetSpan);
      assert.equal(budgetSpan.error_code, "WALL_TIME_SOFT_LIMIT");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
    }
  });

  it("aborts runaway runs at maxWallTimeMs with RUN_BUDGET_EXCEEDED and closes all error spans without X-Server-Timeout", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key-wall-hard";

    let serverTimeoutHeader: string | null = "unexpected";
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      serverTimeoutHeader = req.headers.get("X-Server-Timeout");
      return await new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal ?? req.signal;
        if (sig?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const timer = setTimeout(() => {
          reject(new Error("Test fetch should have been aborted by hard budget"));
        }, 1_000);
        sig?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    };

    const emittedSpans: TraceSpan[] = [];
    try {
      await assert.rejects(
        () =>
          runAgentLoop({
            initialContents: [{ role: "user", parts: [{ text: "超慢请求" }] }],
            profile: "identify",
            softWallTimeMs: 20,
            maxWallTimeMs: 45,
            onEvent: (ev) => {
              if (ev.type === "span") emittedSpans.push(ev.span);
            },
          }),
        (err: unknown) =>
          err instanceof GenAIServiceError &&
          err.httpStatus === 504 &&
          err.code === "RUN_BUDGET_EXCEEDED",
      );

      assert.equal(serverTimeoutHeader, null);
      assert.ok(
        emittedSpans.some(
          (s) =>
            s.name === "llm.turn.1" &&
            s.status === "error" &&
            s.error_code === "RUN_BUDGET_EXCEEDED",
        ),
      );
      assert.ok(
        emittedSpans.some(
          (s) =>
            s.name === "guardrail.run_budget" &&
            s.status === "error" &&
            s.error_code === "RUN_BUDGET_EXCEEDED",
        ),
      );
      assert.ok(
        emittedSpans.some(
          (s) =>
            s.name === "agent.identify" &&
            s.status === "error" &&
            s.error_code === "RUN_BUDGET_EXCEEDED",
        ),
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
    }
  });
});

describe("Token-Driven Context Compaction", () => {
  function buildLongChatHistory(turns: number): ChatMessage[] {
    const list: ChatMessage[] = [];
    for (let i = 1; i <= turns; i += 1) {
      list.push({
        role: "user",
        content: `第 ${i} 轮追问：请问这个标本的叶片边缘、生长习性与季节变化细节有哪些？` + "补充观察记录。".repeat(30),
        ...(i === 1 ? { images: sampleImages } : {}),
      });
      list.push({
        role: "assistant",
        content:
          i === 1
            ? "重要警示：该野生真菌剧毒且不可食用，严禁采摘尝味，宠物疑似误食请立即联系宠物医院。" + "详细形态比对说明。".repeat(40)
            : `第 ${i} 轮专家回复：建议从叶脉纹理、着生方式与环境光照进一步观察确认。` + "展开背景资料介绍。".repeat(40),
      });
    }
    list.push({
      role: "user",
      content: "最后再确认一下：这株植物适合室内散射光养护吗？",
    });
    return list;
  }

  it("skips compaction below the 70% context threshold and compacts cleanly above it while preserving safety conclusions", () => {
    const shortHistory: ChatMessage[] = [
      { role: "user", content: "这是什么植物？" },
      { role: "assistant", content: "这是银杏。" },
      { role: "user", content: "它秋天会变黄吗？" },
    ];
    const noOp = compactChatHistoryForContextWindow({
      messages: shortHistory,
      contextWindow: 262_144,
      reservedTokens: 1_000,
    });
    assert.equal(noOp.compacted, false);
    assert.equal(noOp.messages.length, 3);
    assert.equal(noOp.triggerTokens, Math.floor(262_144 * CONTEXT_COMPACTION_TRIGGER_RATIO));

    const longHistory = buildLongChatHistory(8);
    const compacted = compactChatHistoryForContextWindow({
      messages: longHistory,
      contextWindow: 4_096,
      reservedTokens: 600,
    });

    assert.equal(compacted.compacted, true);
    assert.ok(compacted.compactedMessageCount > 0);
    assert.ok(compacted.estimatedTokensAfter < compacted.estimatedTokensBefore);
    assert.ok(compacted.savedTokens > 0);
    assert.equal(compacted.messages[0]?.role, "user");
    assert.equal(
      compacted.messages.at(-1)?.content,
      "最后再确认一下：这株植物适合室内散射光养护吗？",
    );
    assert.ok(compacted.summaryBlock?.includes("早期对话自动摘要"));
    assert.ok(
      compacted.summaryBlock?.includes("不可食用"),
      "Critical safety warning from early turn must be retained in compacted summary",
    );
    assert.ok(compacted.droppedImageCount >= 1);
  });

  it("triggers automatic compaction inside /api/chat SSE and emits guardrail.context_compaction span", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    const originalWindow = process.env.GEMINI_CONTEXT_WINDOW;
    process.env.GEMINI_API_KEY = "test-key-compaction-sse";
    process.env.MOCK_MODE = "false";
    process.env.GEMINI_CONTEXT_WINDOW = "4096";

    let capturedRequestText = "";
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const body = await req.json();
      capturedRequestText = JSON.stringify(body);
      const ssePayload = `data: ${JSON.stringify({
        candidates: [
          {
            finishReason: "STOP",
            content: { role: "model", parts: [{ text: "适合明亮散射光环境。" }] },
          },
        ],
        usageMetadata: {
          promptTokenCount: 1400,
          candidatesTokenCount: 25,
          totalTokenCount: 1425,
        },
      })}\n\n`;
      return new Response(ssePayload, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    };

    try {
      const messages = buildLongChatHistory(8);
      const res = await chatPOST(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify({
            messages,
            identificationContext: {
              status: "identified",
              reply_markdown: "初始标本档案：鹅膏属高危真菌。",
              images: sampleImages,
            },
          }),
        }),
      );
      assert.equal(res.status, 200);

      const events: AgentStreamEvent[] = [];
      await consumeAgentSseStream(res, { onEvent: (ev) => events.push(ev) });

      assert.ok(
        capturedRequestText.includes("早期对话自动摘要"),
        "Compacted summary should be injected into model prompt",
      );
      assert.ok(
        capturedRequestText.includes("不可食用"),
        "Early safety rule must survive compaction into model prompt",
      );
      assert.ok(
        events.some(
          (e) => e.type === "self_repair" && e.stage === "context_compaction",
        ),
      );

      const finalEvent = events.at(-1);
      assert.equal(finalEvent?.type, "final_result");
      if (finalEvent?.type === "final_result" && finalEvent.kind === "chat") {
        assert.equal(finalEvent.data.pipeline_trace[0]?.step, "context_compaction");
        const compactionSpan = finalEvent.data.trace_spans?.find(
          (s) => s.name === "guardrail.context_compaction",
        );
        assert.ok(compactionSpan);
        assert.equal(compactionSpan.kind, "guardrail");
        assert.equal(compactionSpan.status, "ok");
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
      if (originalMock === undefined) delete process.env.MOCK_MODE;
      else process.env.MOCK_MODE = originalMock;
      if (originalWindow === undefined) delete process.env.GEMINI_CONTEXT_WINDOW;
      else process.env.GEMINI_CONTEXT_WINDOW = originalWindow;
    }
  });
});
