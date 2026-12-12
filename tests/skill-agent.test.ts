import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Part } from "@google/genai";
import { POST } from "../app/api/identify/route";
import { POST as chatPOST } from "../app/api/chat/route";
import * as identifyRoute from "../app/api/identify/route";
import * as chatRoute from "../app/api/chat/route";
import {
  IDENTIFY_MAX_CALLS_PER_TURN,
  MAX_IDENTIFY_TOOL_ROUNDS,
  TOOL_PROFILES,
} from "../lib/harness/policy";
import { AgentIdentifyResponseSchema, type IdentifyImageInput, type IdentifyRequest } from "../lib/schema";
import { listSkillMetadata, readSkill } from "../lib/skills";

const images: IdentifyImageInput[] = [
  { mimeType: "image/jpeg", data: Buffer.from("test-photo-1").toString("base64") },
  { mimeType: "image/png", data: Buffer.from("test-photo-2").toString("base64") },
];

type ModelRequest = {
  serverTimeoutHeader: string | null;
  contents: Array<{ role: string; parts: Part[] }>;
  systemInstruction?: { parts: Part[] };
  tools?: Array<{ functionDeclarations: Array<{ name: string; parametersJsonSchema?: { properties: { skill_id: { enum: string[] } } } }> }>;
  toolConfig?: { functionCallingConfig?: { mode: string } };
  generationConfig?: { maxOutputTokens?: number; thinkingConfig?: { thinkingLevel?: string } };
};
type Reply = string | { parts: Part[]; finishReason?: string; omitUsage?: boolean } |
  { httpStatus: number } | { blocked: true };

/** Intercept the real SDK transport; no model or external lookup may reach the network. */
async function withReplies(replies: Reply[], run: (calls: ModelRequest[]) => Promise<void>) {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  const originalMock = process.env.MOCK_MODE;
  const calls: ModelRequest[] = [];
  process.env.GEMINI_API_KEY = "test-key-no-network";
  process.env.MOCK_MODE = "false";
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).hostname, "generativelanguage.googleapis.com");
    calls.push({ ...await request.json() as ModelRequest, serverTimeoutHeader: request.headers.get("X-Server-Timeout") });
    const reply = replies[calls.length - 1];
    assert.notEqual(reply, undefined, "Unexpected extra model request");
    const headers = { "Content-Type": "application/json" };
    if (typeof reply !== "string" && "httpStatus" in reply) {
      return new Response(JSON.stringify({ error: { code: reply.httpStatus, message: "Simulated API error" } }),
        { status: reply.httpStatus, headers });
    }
    if (typeof reply !== "string" && "blocked" in reply) {
      return new Response(JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }), { headers });
    }
    const parts = typeof reply === "string" ? [{ text: reply }] : reply.parts;
    const omitUsage = typeof reply !== "string" && reply.omitUsage;
    return new Response(JSON.stringify({
      candidates: [{ finishReason: typeof reply === "string" ? "STOP" : reply.finishReason ?? "STOP",
        content: { role: "model", parts } }],
      ...(omitUsage ? {} : { usageMetadata: {
        promptTokenCount: calls.length * 100, candidatesTokenCount: 20, totalTokenCount: calls.length * 100 + 20,
      } }),
    }), { headers });
  };
  try {
    await run(calls);
    assert.equal(calls.length, replies.length);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
    if (originalMock === undefined) delete process.env.MOCK_MODE;
    else process.env.MOCK_MODE = originalMock;
  }
}

function read(id: string, reason = "需要核对本轮照片的形态与风险。", callId = `call-${id}`): Part {
  return { functionCall: { name: "read_skill", args: { skill_id: id, reason }, id: callId },
    thoughtSignature: "original-signature" };
}
function answer(category = "plant") {
  return JSON.stringify({ status: "needs_more_info", reply_markdown: "请补拍关键局部。",
    clarification_questions: ["请补拍关键局部。"],
    identification: { category, common_name: "测试样本", confidence: 0.5 } });
}
function request(extra: Partial<IdentifyRequest> = {}) {
  return new Request("http://localhost/api/identify", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ images, ...extra }) });
}
function lastToolResults(call: ModelRequest) {
  return call.contents.at(-1)!.parts.flatMap((part) => part.functionResponse ? [part.functionResponse] : []);
}
function allInputText(call: ModelRequest) {
  return JSON.stringify(call);
}
function assertMetadataOnly(call: ModelRequest, profile: "identify" | "chat" = "identify") {
  const system = call.systemInstruction?.parts.map((part) => part.text ?? "").join("\n") ?? "";
  for (const skill of listSkillMetadata()) {
    assert.ok(system.includes(skill.description));
    assert.ok(!allInputText(call).includes(JSON.stringify(readSkill(skill.id).body).slice(1, -1)));
  }
  assert.deepEqual(
    call.tools?.[0].functionDeclarations.map((tool) => tool.name),
    [...TOOL_PROFILES[profile].allowedTools],
  );
  assert.equal(call.toolConfig?.functionCallingConfig?.mode, "AUTO");
}

describe("autonomous progressive Skill disclosure", () => {
  for (const id of ["plant", "fungi", "insect", "animal"]) {
    it(`loads ${id} only after its native tool call and returns the body to the model`, async () => {
      await withReplies([{ parts: [read(id)] }, answer(id)], async (calls) => {
        const response = await POST(request());
        assert.equal(response.status, 200);
        const result = AgentIdentifyResponseSchema.parse(await response.json());
        assertMetadataOnly(calls[0]);
        for (const field of ["plant_profile", "animal_tags", "animal_profile", "insect_tags", "insect_profile", "geography_tags", "fun_fact"]) {
          assert.ok(!allInputText(calls[0]).includes(field), `Initial request leaked domain field: ${field}`);
        }
        assert.ok(allInputText(calls[0]).includes("必须先调用 read_skill"));
        assert.ok(calls.every((call) => call.serverTimeoutHeader === null));
        assert.deepEqual(calls[0].contents[0].parts.slice(0, 2), images.map((inlineData) => ({ inlineData })));
        const toolResult = lastToolResults(calls[1])[0];
        assert.equal(toolResult.name, "read_skill");
        assert.equal(toolResult.id, `call-${id}`);
        assert.equal((toolResult.response?.output as { instructions: string }).instructions, readSkill(id).body);
        assert.equal(calls[1].contents.at(-2)?.parts[0].thoughtSignature, "original-signature");
        for (const other of listSkillMetadata().filter((skill) => skill.id !== id)) {
          assert.ok(!allInputText(calls[1]).includes(JSON.stringify(readSkill(other.id).body).slice(1, -1)));
        }
        assert.deepEqual(result.active_skills?.map((skill) => skill.id), [id]);
        assert.deepEqual(result.pipeline_trace.slice(0, 4).map((step) => step.step),
          ["skill_catalog", "skill_decide", "skill_load", "gemma_identify"]);
        assert.ok(result.pipeline_trace[2].detail.includes("需要核对本轮照片"));
        assert.equal(result.pipeline_trace[1].usage?.total_tokens, 120);
        assert.equal(result.usage?.total_tokens, 220);
        assert.ok(calls.every((call) => call.generationConfig?.thinkingConfig?.thinkingLevel === "MINIMAL"));
      });
    });
  }

  it("does not preload a domain from note keywords when the model cannot select an applicable Skill", async () => {
    await withReplies([answer("other")], async (calls) => {
      const result = AgentIdentifyResponseSchema.parse(await (await POST(request({ userNote: "植物" }))).json());
      assertMetadataOnly(calls[0]);
      assert.equal(result.active_skills, undefined);
      assert.equal(result.pipeline_trace.find((step) => step.step === "skill_load")?.status, "skipped");
      assert.ok(!result.pipeline_trace.some((step) => step.step === "visual_classify"));
    });
  });

  it("loads multiple domains in one turn for mixed evidence", async () => {
    await withReplies([{ parts: [read("plant"), read("insect")] }, answer()], async (calls) => {
      const result = await (await POST(request({ userNote: "叶片上有虫，帮我一起判断" }))).json();
      assert.deepEqual(result.active_skills.map((skill: { id: string }) => skill.id), ["plant", "insect"]);
      assert.equal(lastToolResults(calls[1]).length, 2);
      for (const [index, id] of ["plant", "insect"].entries()) {
        assert.equal((lastToolResults(calls[1])[index].response?.output as { instructions: string }).instructions,
          readSkill(id).body);
      }
    });
  });

  it("can discover another Skill after reading the first and retains both tool results", async () => {
    await withReplies([{ parts: [read("plant")] }, { parts: [read("insect")] }, answer()], async (calls) => {
      const result = await (await POST(request())).json();
      assert.deepEqual(result.active_skills.map((skill: { id: string }) => skill.id), ["plant", "insect"]);
      assert.equal(lastToolResults(calls[1])[0].response?.output &&
        (lastToolResults(calls[1])[0].response?.output as { skill_id: string }).skill_id, "plant");
      assert.equal((lastToolResults(calls[2])[0].response?.output as { skill_id: string }).skill_id, "insect");
      assert.equal(calls[2].contents.flatMap((content) => content.parts)
        .filter((part) => part.functionResponse).length, 2);
    });
  });

  it("deduplicates repeated reads without inserting the body a second time", async () => {
    await withReplies([{ parts: [read("plant")] }, { parts: [read("plant", "再次核对", "duplicate")] }, answer()], async (calls) => {
      const result = await (await POST(request())).json();
      const output = lastToolResults(calls[2])[0].response?.output as Record<string, unknown>;
      assert.equal(output.already_loaded, true);
      assert.equal(output.instructions, undefined);
      assert.equal(result.active_skills.length, 1);
      assert.ok(result.pipeline_trace.some((step: { step: string; status: string }) =>
        step.step === "skill_load" && step.status === "skipped"));
    });
  });

  it("reconsiders a previous category using the new images instead of preloading its Skill", async () => {
    await withReplies([{ parts: [read("plant")] }, answer()], async (calls) => {
      const result = await (await POST(request({ previousAnalysis: { category: "fungi", common_name: "旧候选" } }))).json();
      assertMetadataOnly(calls[0]);
      assert.deepEqual(result.active_skills.map((skill: { id: string }) => skill.id), ["plant"]);
      assert.ok(allInputText(calls[0]).includes("旧候选"));
      assert.ok(!allInputText(calls[1]).includes(JSON.stringify(readSkill("fungi").body).slice(1, -1)));
    });
  });

  it("lets non-organism input finish without loading a Skill or calling external services", async () => {
    await withReplies([JSON.stringify({ status: "not_organism", reply_markdown: "主体是建筑。", clarification_questions: [] })], async () => {
      const result = await (await POST(request())).json();
      assert.equal(result.status, "not_organism");
      assert.equal(result.active_skills, undefined);
      assert.equal(result.pipeline_trace.find((step: { step: string }) => step.step === "inaturalist_verify").status, "skipped");
    });
  });
});

describe("Skill tool execution boundaries", () => {
  it("retains the existing route runtime declarations", () => {
    assert.equal(identifyRoute.maxDuration, 120);
    assert.equal(chatRoute.maxDuration, 120);
  });

  it("retries an upstream 504 without losing or repeating the Skill result", async () => {
    await withReplies([{ parts: [read("plant")] }, { httpStatus: 504 }, answer()], async (calls) => {
      const response = await POST(request());
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.deepEqual(result.active_skills.map((skill: { id: string }) => skill.id), ["plant"]);
      assert.deepEqual(calls[1].contents, calls[2].contents);
      assert.ok(calls.every((call) => call.serverTimeoutHeader === null));
    });
  });

  it("reports persistent upstream 504 as model timeout instead of an internal application error", async () => {
    await withReplies([{ httpStatus: 504 }, { httpStatus: 504 }], async () => {
      const response = await POST(request());
      assert.equal(response.status, 504);
      const result = await response.json();
      assert.equal(result.code, "MODEL_TIMEOUT");
      assert.ok(result.error.includes("超时"));
    });
  });

  it("rejects unknown IDs, traversal, URLs, missing reasons, extra fields and other tool names", async () => {
    const invalid: Part[] = [
      read("unknown"), read("../plant"), read("https://example.com"), read("plant", ""),
      { functionCall: { name: "read_skill", args: { skill_id: "plant", reason: "test", path: "secret" } } },
      { functionCall: { name: "read_skill", args: { skill_id: "plant" } } },
      { functionCall: { name: "arbitrary_tool", args: { skill_id: "plant", reason: "test" } } },
    ];
    for (const part of invalid) {
      await withReplies([{ parts: [part] }, answer()], async (calls) => {
        const response = await POST(request());
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.active_skills, undefined);
        assert.ok(lastToolResults(calls[1])[0].response?.error);
        assert.equal(lastToolResults(calls[1])[0].response?.output, undefined);
        assert.ok(result.pipeline_trace.some((step: { status: string }) => step.status === "degraded"));
      });
    }
  });

  it("returns a rejected call to the model so it can repair its arguments", async () => {
    await withReplies([{ parts: [read("invalid")] }, { parts: [read("insect")] }, answer("insect")], async (calls) => {
      const result = await (await POST(request())).json();
      assert.ok(lastToolResults(calls[1])[0].response?.error);
      assert.deepEqual(result.active_skills.map((skill: { id: string }) => skill.id), ["insect"]);
    });
  });

  it("does not treat text claiming to read a Skill as a native call", async () => {
    await withReplies(['{"action":"read_skill","skill_id":"plant"}'], async () => {
      const result = await (await POST(request())).json();
      assert.equal(result.active_skills, undefined);
      assert.ok(!result.pipeline_trace.some((step: { step: string }) => step.step === "skill_decide"));
    });
  });

  it("ignores interim text accompanying a tool call and returns only the final answer", async () => {
    await withReplies([{ parts: [{ text: "INTERIM_SHOULD_NOT_BE_FINAL" }, read("plant")] }, answer()], async () => {
      const result = await (await POST(request())).json();
      assert.equal(result.reply_markdown, "请补拍关键局部。");
    });
  });

  it("closes tools after the round limit and still requests a final answer", async () => {
    const reads = Array.from({ length: MAX_IDENTIFY_TOOL_ROUNDS }, () => ({ parts: [read("plant")] }));
    await withReplies([...reads, answer()], async (calls) => {
      const result = await (await POST(request())).json();
      assert.equal(calls.length, MAX_IDENTIFY_TOOL_ROUNDS + 1);
      assert.equal(calls.at(-1)?.toolConfig?.functionCallingConfig?.mode, "NONE");
      assert.equal(result.active_skills.length, 1);
      assert.ok(result.pipeline_trace.some((step: { step: string }) => step.step === "skill_budget"));
    });
  });

  it("fails safely when the model keeps calling tools after the final-answer boundary", async () => {
    await withReplies(Array.from({ length: MAX_IDENTIFY_TOOL_ROUNDS + 1 }, () => ({ parts: [read("plant")] })), async () => {
      const response = await POST(request());
      assert.equal(response.status, 502);
      assert.equal((await response.json()).code, "INVALID_SKILL_TOOL_RESPONSE");
    });
  });

  it("rejects a tool batch that exceeds the call limit before disclosing bodies", async () => {
    await withReplies([{ parts: Array.from({ length: IDENTIFY_MAX_CALLS_PER_TURN + 1 }, () => read("plant")) }], async () => {
      const response = await POST(request());
      assert.equal(response.status, 502);
    });
  });

  it("never executes a call from truncated or safety-blocked model output", async () => {
    for (const finishReason of ["MAX_TOKENS", "SAFETY"]) {
      await withReplies([{ parts: [read("plant")], finishReason }], async () => {
        const response = await POST(request());
        assert.equal(response.status, finishReason === "SAFETY" ? 422 : 502);
      });
    }
  });

  it("preserves authentication failures and prompt safety blocks without rule-based fallback", async () => {
    for (const reply of [{ httpStatus: 401 }, { blocked: true }] as const) {
      await withReplies([reply], async () => {
        const response = await POST(request({ userNote: "植物" }));
        assert.equal(response.status, "httpStatus" in reply ? 401 : 422);
      });
    }
  });

  it("preserves an authentication failure after a successful Skill read", async () => {
    await withReplies([{ parts: [read("plant")] }, { httpStatus: 401 }], async () => {
      const response = await POST(request());
      assert.equal(response.status, 401);
    });
  });

  it("estimates the final context from tool results and images when usage metadata is absent", async () => {
    await withReplies([{ parts: [read("plant")], omitUsage: true }, { parts: [{ text: answer() }], omitUsage: true }], async () => {
      const result = await (await POST(request())).json();
      assert.equal(result.usage.estimated, true);
      assert.ok(result.usage.prompt_tokens > 2 * 258);
      assert.ok(result.usage.prompt_tokens > result.pipeline_trace[1].usage.prompt_tokens);
    });
  });

  it("labels Mock Mode as simulated Skill disclosure without calling any API", async () => {
    await withReplies([], async () => {
      process.env.MOCK_MODE = "true";
      const result = await (await POST(request({ mockScenario: "identified" }))).json();
      assert.equal(result.pipeline_trace[0].step, "skill_catalog");
      assert.ok(result.pipeline_trace[0].detail.includes("未调用真实 API"));
      assert.deepEqual(result.active_skills.map((skill: { id: string }) => skill.id), ["plant"]);
    });
  });
});

describe("expert chat uses the same autonomous Skill loop", () => {
  it("chooses new domains from the question and photos rather than forcing the specimen's category", async () => {
    await withReplies([{ parts: [read("plant"), read("insect")] }, "已结合叶片与虫体特征给出建议。"], async (calls) => {
      const response = await chatPOST(new Request("http://localhost/api/chat", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({
          messages: [{ role: "user", content: "叶片上的虫是什么？", images }],
          identificationContext: { status: "identified", reply_markdown: "植物报告", images: images.slice(0, 1),
            identification: { category: "plant", common_name: "植物" } },
        }) }));
      assert.equal(response.status, 200);
      const result = await response.json();
      assertMetadataOnly(calls[0], "chat");
      assert.ok(calls.every((call) => call.serverTimeoutHeader === null));
      assert.deepEqual(result.active_skills.map((skill: { id: string }) => skill.id), ["plant", "insect"]);
      assert.equal(lastToolResults(calls[1]).length, 2);
      assert.equal(calls[1].contents[0].parts[0].inlineData?.data, images[0].data);
      assert.equal(result.pipeline_trace.at(-1).step, "gemma_chat");
      assert.ok(calls.every((call) => call.generationConfig?.thinkingConfig?.thinkingLevel === "MINIMAL"));
    });
  });

  it("keeps baseline safety without loading any domain", async () => {
    await withReplies(["请补充样本信息。"], async (calls) => {
      const response = await chatPOST(new Request("http://localhost/api/chat", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "这个能泡水吗" }] }) }));
      const result = await response.json();
      assert.equal(response.status, 200);
      assert.equal(result.active_skills, undefined);
      assert.ok(allInputText(calls[0]).includes("图像识别不能作为可食用或入药依据"));
      assert.ok(allInputText(calls[0]).includes("联系宠物医院"));
    });
  });
});
