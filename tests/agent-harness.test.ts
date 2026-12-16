import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Part } from "@google/genai";
import { z } from "zod";
import { POST as chatPOST } from "../app/api/chat/route";
import { POST as identifyPOST } from "../app/api/identify/route";
import {
  canExecuteTool,
  createBatchTrackingState,
  createDefaultToolRegistry,
  createEmptyEvidenceBag,
  TOOL_PROFILES,
  ToolRegistry,
  type ToolContext,
  type ToolDefinition,
  type ToolProfile,
} from "../lib/harness";
import { clearINaturalistCache } from "../lib/inaturalist";
import {
  AgentIdentifyResponseSchema,
  type IdentifyImageInput,
} from "../lib/schema";
import { listSkillMetadata, MAX_ACTIVE_SKILLS } from "../lib/skills";
import { clearCommonsCache } from "../lib/wikimedia-commons";
import { clearWikipediaCache } from "../lib/wikipedia";
import { imageBytes, isReview, reviewAnswer } from "./helpers/commons-fixtures";

const sampleImages: IdentifyImageInput[] = [
  {
    mimeType: "image/jpeg",
    data: Buffer.from("harness-test-photo").toString("base64"),
  },
];

type CapturedModelReq = {
  contents: Array<{ role: string; parts: Part[] }>;
  systemInstruction?: { parts: Part[] };
  tools?: Array<{ functionDeclarations: Array<{ name: string }> }>;
  toolConfig?: { functionCallingConfig?: { mode: string } };
};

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

function lastToolResponses(req: CapturedModelReq) {
  return (req.contents.at(-1)?.parts ?? []).flatMap((part) =>
    part.functionResponse ? [part.functionResponse] : [],
  );
}

describe("Unified Tool Registry, Profiles & Parallel Isolation", () => {
  it("enforces distinct Tool Profiles for identify (5 tools) and chat (4 tools)", () => {
    const registry = createDefaultToolRegistry();
    assert.deepEqual(
      registry.listForProfile(TOOL_PROFILES.identify).map((t) => t.name),
      [
        "read_skill",
        "verify_inaturalist",
        "lookup_conservation",
        "lookup_wikipedia",
        "read_wikipedia_sections",
        "search_reference_images",
      ],
    );
    assert.deepEqual(
      registry.listForProfile(TOOL_PROFILES.chat).map((t) => t.name),
      [
        "read_skill",
        "verify_inaturalist",
        "lookup_conservation",
        "lookup_wikipedia",
        "read_wikipedia_sections",
      ],
    );

    const searchTool = registry.get("search_reference_images")!;
    assert.equal(canExecuteTool(TOOL_PROFILES.identify, searchTool).allowed, true);
    assert.equal(canExecuteTool(TOOL_PROFILES.chat, searchTool).allowed, false);

    // Permission-level restriction blocks external_network tools even if listed
    const offlineProfile: ToolProfile = {
      ...TOOL_PROFILES.chat,
      allowedPermissions: ["read_local", "verification"],
    };
    assert.equal(
      canExecuteTool(offlineProfile, registry.get("verify_inaturalist")!).allowed,
      false,
    );
    assert.equal(
      canExecuteTool(offlineProfile, registry.get("lookup_conservation")!).allowed,
      true,
    );
  });

  it("executes batch calls concurrently via Promise.allSettled with per-tool timeout and error isolation", async () => {
    const registry = new ToolRegistry();
    const fastTool: ToolDefinition<{ label: string }> = {
      name: "lookup_conservation",
      permission: "verification",
      timeoutMs: 200,
      schema: z.object({ label: z.string() }).strict(),
      buildDeclaration: () => ({ name: "lookup_conservation", description: "fast" }),
      async execute(args) {
        await new Promise((r) => setTimeout(r, 15));
        return {
          ok: true,
          status: "ok",
          traceStep: "fast_ok",
          detail: `fast:${args.label}`,
          response: { output: { ok: true, label: args.label } },
        };
      },
    };
    const slowTool: ToolDefinition<{ query: string }> = {
      name: "verify_inaturalist",
      permission: "external_network",
      timeoutMs: 45,
      schema: z.object({ query: z.string() }).strict(),
      buildDeclaration: () => ({ name: "verify_inaturalist", description: "slow" }),
      async execute(_args, _ctx, signal) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 400);
          signal.addEventListener("abort", () => {
            clearTimeout(t);
            resolve();
          });
        });
        return {
          ok: true,
          status: "ok",
          traceStep: "slow_should_timeout",
          detail: "should not complete",
          response: { output: { late: true } },
        };
      },
    };
    const failingTool: ToolDefinition<{ query: string }> = {
      name: "lookup_wikipedia",
      permission: "external_network",
      timeoutMs: 200,
      schema: z.object({ query: z.string() }).strict(),
      buildDeclaration: () => ({ name: "lookup_wikipedia", description: "throws" }),
      async execute() {
        throw new Error("Simulated upstream crash");
      },
    };
    registry.register(fastTool).register(slowTool).register(failingTool);

    const ctx: ToolContext = {
      profile: "identify",
      catalog: listSkillMetadata(),
      loadedSkills: new Map(),
      evidence: createEmptyEvidenceBag(),
      maxSkills: MAX_ACTIVE_SKILLS,
      fetchImpl: fetch,
    };

    const started = Date.now();
    const batch = await registry.executeBatch(
      [
        { name: "lookup_conservation", id: "c1", args: { label: "alpha" } },
        { name: "verify_inaturalist", id: "c2", args: { query: "hang" } },
        { name: "lookup_wikipedia", id: "c3", args: { query: "boom" } },
      ],
      TOOL_PROFILES.identify,
      ctx,
      createBatchTrackingState(),
      1,
    );
    const elapsed = Date.now() - started;

    // Timeout isolation ensured the batch didn't wait 400ms for the hanging tool
    assert.ok(elapsed < 280, `Expected concurrent timeout isolation (<280ms), got ${elapsed}ms`);
    assert.equal(batch.toolParts.length, 3);
    assert.deepEqual(batch.toolParts[0].functionResponse?.response, {
      output: { ok: true, label: "alpha" },
    });
    assert.equal(
      (batch.toolParts[1].functionResponse?.response?.error as { code: string })?.code,
      "TOOL_TIMEOUT",
    );
    assert.equal(
      (batch.toolParts[2].functionResponse?.response?.error as { code: string })?.code,
      "TOOL_EXECUTION_ERROR",
    );
    assert.equal(batch.records[0].status, "ok");
    assert.equal(batch.records[1].errorCode, "TOOL_TIMEOUT");
    assert.equal(batch.records[2].errorCode, "TOOL_EXECUTION_ERROR");
  });
});

describe("Closed-Loop Identify Agent (Observe -> Tool Verify -> Revise -> Finalize)", () => {
  it("runs a full multi-tool closed loop concurrently and reuses in-loop evidence without sidecar calls", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    clearINaturalistCache();
    clearWikipediaCache();
    clearCommonsCache();
    process.env.GEMINI_API_KEY = "test-key-harness";
    process.env.MOCK_MODE = "false";

    const modelCalls: CapturedModelReq[] = [];
    const counts = { inat: 0, wiki: 0, commons: 0 };

    const scriptedReplies: Part[][] = [
      // Round 1: read domain skill
      [
        {
          functionCall: {
            name: "read_skill",
            id: "call-skill",
            args: { skill_id: "animal", reason: "照片中为犬类动物，需读取动物规范。" },
          },
          thoughtSignature: "sig-round-1",
        },
      ],
      // Round 2: concurrently verify iNaturalist + lookup conservation
      [
        {
          functionCall: {
            name: "verify_inaturalist",
            id: "call-inat",
            args: {
              query: "Canis lupus familiaris",
              category_hint: "animal",
              common_name: "法国斗牛犬",
              reference_query_en: "French Bulldog",
              reason: "核验家犬学名分类链与周边观测。",
            },
          },
        },
        {
          functionCall: {
            name: "lookup_conservation",
            id: "call-cons",
            args: {
              scientific_name: "Canis lupus familiaris",
              category: "animal",
              reason: "确认驯化犬种保护归属。",
            },
          },
        },
      ],
      // Round 3: after observing iNat is species-level domesticated, concurrently fetch Wikipedia + Commons
      [
        {
          functionCall: {
            name: "lookup_wikipedia",
            id: "call-wiki",
            args: {
              preferred_language: "zh",
              query_zh: "法国斗牛犬",
              query_en: "French Bulldog",
              reason: "iNaturalist 仅核验到家犬物种级，需补充具体品种百科资料与首图。",
              prefer_wikipedia_reference: true,
            },
          },
        },
        {
          functionCall: {
            name: "search_reference_images",
            id: "call-commons",
            args: {
              queries: ["French Bulldog"],
              limit: 2,
              reason: "补充法国斗牛犬参考图库。",
            },
          },
        },
      ],
      // Round 4: Final JSON informed by all in-loop evidence
      [
        {
          text: JSON.stringify({
            status: "identified",
            reply_markdown: "结合百科与形态特征判定为法国斗牛犬。",
            clarification_questions: [],
            identification: {
              category: "animal",
              common_name: "法国斗牛犬",
              scientific_name: "Canis lupus familiaris",
              taxonomy: { family: "犬科 (Canidae)", genus: "犬属 (Canis)" },
              confidence: 0.95,
              key_visual_features: ["蝙蝠状直立大耳", "短吻宽额"],
              risk_notes: "短吻犬种夏季易中暑，运动需防暑降温。",
              habitat_and_care: "伴侣犬，适合室内温和环境。",
              geography_tags: {
                origin: { valuable: true, value: "法国培育品种" },
                distribution: { valuable: false, value: "" },
              },
              animal_tags: [
                { label: "体型", value: "小型紧凑" },
                { label: "耳型", value: "直立蝙蝠耳" },
                { label: "性情", value: "温和亲人" },
                { label: "被毛", value: "短而平滑" },
              ],
              animal_appearance: "双耳直立如蝠翼，短吻圆额——敦实矫健，神态机敏憨萌。",
              animal_profile: {
                sections: [
                  { title: "辨识要点", paragraph: "", points: ["直立蝙蝠耳与紧凑短吻。"] },
                  { title: "品种特点", paragraph: "", points: ["起源于 19 世纪法国的伴侣犬。"] },
                  { title: "接触与养护提醒", paragraph: "", points: ["短吻犬注意防暑与呼吸散热。"] },
                ],
                fun_fact: "法国斗牛犬因标志性的直立大耳常被昵称为蝙蝠耳犬。",
              },
            },
          }),
        },
      ],
    ];

    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "generativelanguage.googleapis.com") {
        const body = (await req.json()) as CapturedModelReq;
        if (isReview(body)) return jsonResponse(modelTurn([{ text: JSON.stringify(reviewAnswer(body)) }]));
        modelCalls.push(body);
        const turnIndex = modelCalls.length - 1;
        assert.ok(turnIndex < scriptedReplies.length, "Should not trigger extra sidecar LLM call");
        return jsonResponse(
          modelTurn(scriptedReplies[turnIndex], (turnIndex + 1) * 150, 40),
        );
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa") {
        counts.inat += 1;
        return jsonResponse({
          results: [
            {
              id: 47144,
              name: "Canis familiaris",
              rank: "species",
              preferred_common_name: "家犬",
              default_photo: { medium_url: "https://example.com/dog-base.jpg" },
              ancestors: [
                { rank: "kingdom", name: "Animalia", preferred_common_name: "动物界" },
                { rank: "phylum", name: "Chordata", preferred_common_name: "脊索动物门" },
                { rank: "class", name: "Mammalia", preferred_common_name: "哺乳纲" },
                { rank: "order", name: "Carnivora", preferred_common_name: "食肉目" },
                { rank: "family", name: "Canidae", preferred_common_name: "犬科" },
                { rank: "genus", name: "Canis", preferred_common_name: "犬属" },
              ],
            },
          ],
        });
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa/47144") {
        return jsonResponse({
          results: [
            {
              id: 47144,
              name: "Canis familiaris",
              rank: "species",
              preferred_common_name: "家犬",
              ancestors: [
                { rank: "kingdom", name: "Animalia", preferred_common_name: "动物界" },
                { rank: "phylum", name: "Chordata", preferred_common_name: "脊索动物门" },
                { rank: "class", name: "Mammalia", preferred_common_name: "哺乳纲" },
                { rank: "order", name: "Carnivora", preferred_common_name: "食肉目" },
                { rank: "family", name: "Canidae", preferred_common_name: "犬科" },
                { rank: "genus", name: "Canis", preferred_common_name: "犬属" },
              ],
            },
          ],
        });
      }
      if (url.hostname === "zh.wikipedia.org" && url.pathname.includes("/page/summary/")) {
        counts.wiki += 1;
        return jsonResponse({
          type: "standard",
          title: "法國鬥牛犬",
          extract: "法國鬥牛犬是一種小型伴侶犬，以直立蝙蝠耳著稱。",
          thumbnail: { source: "https://example.com/french-bulldog.jpg" },
          content_urls: { desktop: { page: "https://zh.wikipedia.org/wiki/法国斗牛犬" } },
        });
      }
      if (url.hostname === "commons.wikimedia.org") {
        counts.commons += 1;
        return jsonResponse({
          batchcomplete: true,
          query: {
            pages: [1, 2, 3, 4, 5, 6].map((n) => ({
              title: `File:French Bulldog ${n}.jpg`,
              index: n,
              imageinfo: [
                {
                  url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/French_Bulldog_${n}.jpg`,
                  descriptionurl: `https://commons.wikimedia.org/wiki/File:French_Bulldog_${n}.jpg`,
                  mime: "image/jpeg",
                  width: 1000,
                  height: 800,
                },
              ],
            })),
          },
        });
      }
      if (url.hostname === "upload.wikimedia.org") return imageBytes();
      throw new Error(`Unexpected fetch URL: ${req.url}`);
    };

    try {
      const res = await identifyPOST(
        new Request("http://localhost/api/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ images: sampleImages }),
        }),
      );
      assert.equal(res.status, 200);
      const data = AgentIdentifyResponseSchema.parse(await res.json());

      // Exact 4 loop turns; NO extra sidecar decideWikipediaLookupWithGemma call
      assert.equal(modelCalls.length, 4);
      // Every external API called ONCE (in-loop) and reused during reconciliation
      assert.equal(counts.inat, 1);
      assert.equal(counts.wiki, 1);
      assert.equal(counts.commons, 1);

      // Verify evidence actually flowed back to the model in functionResponses
      const round2Responses = lastToolResponses(modelCalls[2]);
      assert.equal(round2Responses.length, 2);
      assert.equal((round2Responses[0].response?.output as { domesticated: boolean }).domesticated, true);
      assert.equal((round2Responses[1].response?.output as { national_protection: unknown }).national_protection, null);

      const round3Responses = lastToolResponses(modelCalls[3]);
      assert.equal(round3Responses.length, 2);
      const wikiOut = round3Responses[0].response?.output as { summary: string };
      assert.ok(wikiOut.summary.includes("法国斗牛犬"), "Wikipedia summary should be converted to Simplified Chinese and fed to model");

      // Classification comes from iNat; all three photos passed Commons visual review.
      assert.equal(data.identification?.taxonomy.source, "inaturalist");
      assert.equal(data.identification?.verification.reference_source, "wikimedia_commons");
      assert.equal(data.identification?.verification.reference_images?.length, 3);
      assert.equal(data.usage?.total_tokens, 640);
      assert.equal(data.cumulative_usage?.total_tokens, 190 + 340 + 490 + 640 + 150);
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

  it("feeds zero local GPS observations back to the model so it can lower confidence and request clarification", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    clearINaturalistCache();
    process.env.GEMINI_API_KEY = "test-key-harness";
    process.env.MOCK_MODE = "false";

    const modelCalls: CapturedModelReq[] = [];
    let sawLocalObsQuery = false;

    const replies: Part[][] = [
      [
        {
          functionCall: {
            name: "read_skill",
            id: "c-fungi",
            args: { skill_id: "fungi", reason: "疑似野生伞菌，需先读真菌规范。" },
          },
        },
        {
          functionCall: {
            name: "verify_inaturalist",
            id: "c-inat",
            args: {
              query: "Amanita phalloides",
              category_hint: "fungi",
              reason: "核验周边是否有毒鹅膏观测记录。",
            },
          },
        },
      ],
      [
        {
          text: JSON.stringify({
            status: "needs_more_info",
            reply_markdown: "附近 100km 暂无该种公开记录且照片未见菌托，已下调置信度并请补拍关键特征。",
            clarification_questions: ["请补拍菌柄基部是否带苞状菌托及菌褶细节。"],
            identification: {
              category: "fungi",
              common_name: "疑似鹅膏属真菌",
              scientific_name: "Amanita",
              confidence: 0.62,
              key_visual_features: ["淡黄绿色菌盖"],
              risk_notes: "剧毒嫌疑，严禁采摘或食用。",
            },
          }),
        },
      ],
    ];

    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "generativelanguage.googleapis.com") {
        modelCalls.push((await req.json()) as CapturedModelReq);
        return jsonResponse(modelTurn(replies[modelCalls.length - 1]));
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa") {
        return jsonResponse({
          results: [{ id: 52135, name: "Amanita phalloides", rank: "species", preferred_common_name: "毒鹅膏" }],
        });
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa/52135") {
        return jsonResponse({ results: [{ id: 52135, name: "Amanita phalloides", rank: "species", ancestors: [] }] });
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/observations") {
        sawLocalObsQuery = true;
        assert.equal(url.searchParams.get("lat"), "31.23");
        assert.equal(url.searchParams.get("lng"), "121.47");
        return jsonResponse({ total_results: 0 });
      }
      throw new Error(`Unexpected fetch: ${req.url}`);
    };

    try {
      const res = await identifyPOST(
        new Request("http://localhost/api/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            images: sampleImages,
            context: { lat: 31.23, lng: 121.47, locationName: "上海" },
          }),
        }),
      );
      assert.equal(res.status, 200);
      const result = AgentIdentifyResponseSchema.parse(await res.json());
      assert.equal(sawLocalObsQuery, true);
      assert.equal(result.status, "needs_more_info");
      assert.equal(result.identification?.fungi_profile, undefined);

      // Model received local_observations_count === 0 + guidance before generating final answer
      const inatToolResp = lastToolResponses(modelCalls[1]).find(
        (r) => r.name === "verify_inaturalist",
      )?.response?.output as {
        local_observations_count: number;
        evidence_guidance: string[];
      };
      assert.equal(inatToolResp.local_observations_count, 0);
      assert.ok(
        inatToolResp.evidence_guidance.some((g) => g.includes("100km") && g.includes("暂无公开观测记录")),
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
      if (originalMock === undefined) delete process.env.MOCK_MODE;
      else process.env.MOCK_MODE = originalMock;
      clearINaturalistCache();
    }
  });

  it("upgrades parallel conservation checks with IUCN from concurrent verify_inaturalist and reconciles species switches", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    clearINaturalistCache();
    clearWikipediaCache();
    clearCommonsCache();
    process.env.GEMINI_API_KEY = "test-key-harness";
    process.env.MOCK_MODE = "false";

    let turn = 0;
    const replies: Part[][] = [
      // Parallel verify_inaturalist + lookup_conservation in the SAME turn
      [
        { functionCall: { name: "read_skill", args: { skill_id: "animal", reason: "核对动物规范。" } } },
        {
          functionCall: {
            name: "verify_inaturalist",
            id: "c-inat",
            args: { query: "Ailuropoda melanoleuca", category_hint: "animal", reason: "核验大熊猫" },
          },
        },
        {
          functionCall: {
            name: "lookup_conservation",
            id: "c-cons",
            args: { scientific_name: "Ailuropoda melanoleuca", category: "animal", reason: "核验保护级别" },
          },
        },
      ],
      [
        {
          text: JSON.stringify({
            status: "identified",
            reply_markdown: "识别为大熊猫。",
            clarification_questions: [],
            identification: {
              category: "animal",
              common_name: "大熊猫",
              scientific_name: "Ailuropoda melanoleuca",
              taxonomy: { family: "熊科 (Ursidae)", genus: "大熊猫属 (Ailuropoda)" },
              confidence: 0.98,
              key_visual_features: ["黑白毛色", "黑眼圈"],
              risk_notes: "",
              habitat_and_care: "竹林栖息。",
            },
          }),
        },
      ],
    ];

    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "generativelanguage.googleapis.com") {
        const res = modelTurn(replies[turn]);
        turn += 1;
        return jsonResponse(res);
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa") {
        // Conservation must wait for this same-batch lookup's global assessment.
        await new Promise((r) => setTimeout(r, 20));
        return jsonResponse({
          results: [
            {
              id: 41663,
              name: "Ailuropoda melanoleuca",
              rank: "species",
              preferred_common_name: "大熊猫",
              default_photo: { medium_url: "https://example.com/panda.jpg" },
              conservation_statuses: [
                {
                  status: "VU",
                  authority: "IUCN Red List",
                  place: null,
                  taxon_name: "Ailuropoda melanoleuca",
                  url: "https://www.iucnredlist.org/species/712/121745669",
                },
              ],
              ancestors: [
                { rank: "kingdom", name: "Animalia", preferred_common_name: "动物界" },
                { rank: "family", name: "Ursidae", preferred_common_name: "熊科" },
                { rank: "genus", name: "Ailuropoda", preferred_common_name: "大熊猫属" },
              ],
            },
          ],
        });
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa/41663") {
        return jsonResponse({
          results: [
            {
              id: 41663,
              name: "Ailuropoda melanoleuca",
              rank: "species",
              conservation_statuses: [
                {
                  status: "VU",
                  authority: "IUCN Red List",
                  place: null,
                  taxon_name: "Ailuropoda melanoleuca",
                  url: "https://www.iucnredlist.org/species/712/121745669",
                },
              ],
              ancestors: [
                { rank: "kingdom", name: "Animalia", preferred_common_name: "动物界" },
                { rank: "family", name: "Ursidae", preferred_common_name: "熊科" },
                { rank: "genus", name: "Ailuropoda", preferred_common_name: "大熊猫属" },
              ],
            },
          ],
        });
      }
      if (url.hostname === "commons.wikimedia.org") {
        return jsonResponse({ batchcomplete: true, query: { pages: [] } });
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    };

    try {
      const res = await identifyPOST(
        new Request("http://localhost/api/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ images: sampleImages }),
        }),
      );
      assert.equal(res.status, 200);
      const data = AgentIdentifyResponseSchema.parse(await res.json());
      // The model already sees BOTH 国家一级 and IUCN 易危 in the same batch response.
      assert.equal(data.identification?.verification.animal_conservation?.protection?.level, "国家一级");
      assert.equal(data.identification?.verification.animal_conservation?.iucn?.level, "易危");
      // Model checked iNat in-loop and skipped Wikipedia -> zero extra sidecar LLM calls
      assert.equal(turn, 2);
      assert.equal(data.identification?.verification.reference_source, undefined);
      assert.deepEqual(data.identification?.verification.reference_images, []);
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

  it("discards stale in-loop evidence and backfills authoritative checks when the model switches species on its final turn", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    clearINaturalistCache();
    clearWikipediaCache();
    clearCommonsCache();
    process.env.GEMINI_API_KEY = "test-key-harness";
    process.env.MOCK_MODE = "false";

    const inatQueries: string[] = [];
    const wikiQueries: string[] = [];
    let modelTurnIndex = 0;

    const replies: Part[][] = [
      // Round 1: model initially investigates wrong candidate "Acer palmatum"
      [
        { functionCall: { name: "read_skill", args: { skill_id: "plant", reason: "核对植物规范。" } } },
        {
          functionCall: {
            name: "verify_inaturalist",
            id: "c-wrong-inat",
            args: { query: "Acer palmatum", category_hint: "plant", reason: "初判鸡爪槭" },
          },
        },
        {
          functionCall: {
            name: "lookup_wikipedia",
            id: "c-wrong-wiki",
            args: {
              preferred_language: "zh",
              query_zh: "鸡爪槭",
              query_en: "Acer palmatum",
              reason: "查鸡爪槭资料",
            },
          },
        },
      ],
      // Round 2: model revises conclusion to Ginkgo biloba without re-calling tools
      [
        {
          text: JSON.stringify({
            status: "identified",
            reply_markdown: "复核扇形叶脉后改判为银杏。",
            clarification_questions: [],
            identification: {
              category: "plant",
              common_name: "银杏",
              scientific_name: "Ginkgo biloba",
              taxonomy: { family: "银杏科 (Ginkgoaceae)", genus: "银杏属 (Ginkgo)" },
              confidence: 0.93,
              key_visual_features: ["扇形叶片与二叉分枝叶脉"],
              risk_notes: "",
              habitat_and_care: "喜光照。",
            },
          }),
        },
      ],
      // This premature skip is replaced below by a post-verification final report.
      [
        {
          text: JSON.stringify({ action: "skip", reason: "iNaturalist 已准确核验银杏物种级信息。" }),
        },
      ],
    ];

    replies[2] = replies[1];
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "generativelanguage.googleapis.com") {
        const res = modelTurn(replies[modelTurnIndex]);
        modelTurnIndex += 1;
        return jsonResponse(res);
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa") {
        const q = url.searchParams.get("q") ?? "";
        inatQueries.push(q);
        return jsonResponse({
          results: [
            {
              id: q.includes("Ginkgo") ? 54965 : 53915,
              name: q,
              rank: "species",
              preferred_common_name: q.includes("Ginkgo") ? "银杏" : "鸡爪槭",
              default_photo: {
                medium_url: q.includes("Ginkgo")
                  ? "https://example.com/ginkgo.jpg"
                  : "https://example.com/maple.jpg",
              },
              ancestors: [
                { rank: "kingdom", name: "Plantae", preferred_common_name: "植物界" },
                {
                  rank: "family",
                  name: q.includes("Ginkgo") ? "Ginkgoaceae" : "Sapindaceae",
                  preferred_common_name: q.includes("Ginkgo") ? "银杏科" : "无患子科",
                },
                {
                  rank: "genus",
                  name: q.includes("Ginkgo") ? "Ginkgo" : "Acer",
                  preferred_common_name: q.includes("Ginkgo") ? "银杏属" : "槭属",
                },
              ],
            },
          ],
        });
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname.startsWith("/v1/taxa/")) {
        const isGinkgo = url.pathname.endsWith("/54965");
        return jsonResponse({
          results: [
            {
              id: isGinkgo ? 54965 : 53915,
              name: isGinkgo ? "Ginkgo biloba" : "Acer palmatum",
              rank: "species",
              ancestors: [
                { rank: "kingdom", name: "Plantae", preferred_common_name: "植物界" },
                {
                  rank: "family",
                  name: isGinkgo ? "Ginkgoaceae" : "Sapindaceae",
                  preferred_common_name: isGinkgo ? "银杏科" : "无患子科",
                },
                {
                  rank: "genus",
                  name: isGinkgo ? "Ginkgo" : "Acer",
                  preferred_common_name: isGinkgo ? "银杏属" : "槭属",
                },
              ],
            },
          ],
        });
      }
      if (url.hostname === "zh.wikipedia.org" && url.pathname.includes("/page/summary/")) {
        const q = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
        wikiQueries.push(q);
        return jsonResponse({
          type: "standard",
          title: q,
          thumbnail: { source: "https://example.com/stale-maple.jpg" },
          content_urls: { desktop: { page: `https://zh.wikipedia.org/wiki/${encodeURIComponent(q)}` } },
        });
      }
      if (url.hostname === "commons.wikimedia.org") {
        return jsonResponse({ batchcomplete: true, query: { pages: [] } });
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    };

    try {
      const res = await identifyPOST(
        new Request("http://localhost/api/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ images: sampleImages }),
        }),
      );
      assert.equal(res.status, 200);
      const data = AgentIdentifyResponseSchema.parse(await res.json());

      assert.deepEqual(inatQueries, ["Acer palmatum", "Ginkgo biloba"]);
      assert.deepEqual(wikiQueries, ["鸡爪槭", "银杏"]);
      // New text evidence is acquired before the revised report; no upstream photo substitutes.
      assert.equal(data.identification?.verification.reference_image_url, undefined);
      assert.equal(data.identification?.verification.plant_conservation?.protection?.level, "国家一级");
      assert.ok(data.identification?.risk_notes?.includes("国家一级"));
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

  it("never falls back to iNaturalist generic dog photo for French Bulldog when in-loop verify_inaturalist ran without lookup_wikipedia", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    clearINaturalistCache();
    clearWikipediaCache();
    clearCommonsCache();
    process.env.GEMINI_API_KEY = "test-key-frenchie-regression";
    process.env.MOCK_MODE = "false";

    const commonsQueries: string[] = [];
    const wikiQueries: string[] = [];
    let modelTurnIndex = 0;

    const replies: Part[][] = [
      // Round 1: model verifies iNaturalist in-loop (returns generic 家犬 / Canis familiaris)
      [
        { functionCall: { name: "read_skill", args: { skill_id: "animal", reason: "核对动物规范。" } } },
        { functionCall: { name: "lookup_conservation", args: { scientific_name: "Canis lupus familiaris", category: "animal", reason: "核对家犬名录。" } } },
        {
          functionCall: {
            name: "verify_inaturalist",
            id: "c-dog-inat",
            args: {
              query: "Canis lupus familiaris",
              category_hint: "animal",
              common_name: "法国斗牛犬",
              reference_query_en: "French Bulldog",
              reason: "核验家犬分类链。",
            },
          },
        },
      ],
      // Round 2: model outputs final JSON directly WITHOUT calling lookup_wikipedia in-loop
      [
        {
          text: JSON.stringify({
            status: "identified",
            reply_markdown: "判定为法国斗牛犬。",
            clarification_questions: [],
            identification: {
              category: "animal",
              common_name: "法国斗牛犬",
              scientific_name: "Canis lupus familiaris",
              taxonomy: { family: "犬科 (Canidae)", genus: "犬属 (Canis)" },
              confidence: 0.96,
              key_visual_features: ["直立蝙蝠耳", "短吻宽额"],
              risk_notes: "",
              habitat_and_care: "室内伴侣犬。",
            },
          }),
        },
      ],
      // Fallback decideWikipediaLookupWithGemma triggered by reconcile because domesticated breed != generic iNat species
      [
        {
          functionCall: {
            name: "lookup_wikipedia",
            id: "c-fallback-wiki",
            args: {
              preferred_language: "zh",
              query_zh: "法国斗牛犬",
              query_en: "French Bulldog",
              reason: "iNaturalist 仅核验到家犬物种级，需要查询法国斗牛犬具体品种词条与参考图。",
              prefer_wikipedia_reference: true,
            },
          },
        },
      ],
    ];

    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "generativelanguage.googleapis.com") {
        const body = await req.json() as CapturedModelReq;
        if (isReview(body)) return jsonResponse(modelTurn([{ text: JSON.stringify(reviewAnswer(body)) }]));
        const res = modelTurn(replies[modelTurnIndex]);
        modelTurnIndex += 1;
        return jsonResponse(res);
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa") {
        return jsonResponse({
          results: [
            {
              id: 47144,
              name: "Canis familiaris",
              rank: "species",
              preferred_common_name: "家犬",
              default_photo: { medium_url: "https://example.com/generic-dog-inat.jpg" },
              ancestors: [
                { rank: "kingdom", name: "Animalia", preferred_common_name: "动物界" },
                { rank: "family", name: "Canidae", preferred_common_name: "犬科" },
                { rank: "genus", name: "Canis", preferred_common_name: "犬属" },
              ],
            },
          ],
        });
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa/47144") {
        return jsonResponse({
          results: [
            {
              id: 47144,
              name: "Canis familiaris",
              rank: "species",
              preferred_common_name: "家犬",
              ancestors: [
                { rank: "kingdom", name: "Animalia", preferred_common_name: "动物界" },
                { rank: "family", name: "Canidae", preferred_common_name: "犬科" },
                { rank: "genus", name: "Canis", preferred_common_name: "犬属" },
              ],
            },
          ],
        });
      }
      if (url.hostname === "zh.wikipedia.org" && url.pathname.includes("/page/summary/")) {
        wikiQueries.push(decodeURIComponent(url.pathname.split("/").at(-1) ?? ""));
        return jsonResponse({
          type: "standard",
          title: "法国斗牛犬",
          extract: "法国斗牛犬是一种小型伴侣犬。",
          thumbnail: { source: "https://example.com/french-bulldog-wiki.jpg" },
          content_urls: { desktop: { page: "https://zh.wikipedia.org/wiki/法国斗牛犬" } },
        });
      }
      if (url.hostname === "commons.wikimedia.org") {
        commonsQueries.push(url.searchParams.get("gsrsearch") ?? "");
        return jsonResponse({
          batchcomplete: true,
          query: {
            pages: [1, 2, 3, 4, 5, 6].map((n) => ({
              title: `File:French Bulldog ${n}.jpg`,
              index: n,
              imageinfo: [
                {
                  url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/French_Bulldog_${n}.jpg`,
                  descriptionurl: `https://commons.wikimedia.org/wiki/File:French_Bulldog_${n}.jpg`,
                  mime: "image/jpeg",
                  width: 1000,
                  height: 800,
                },
              ],
            })),
          },
        });
      }
      if (url.hostname === "upload.wikimedia.org") return imageBytes();
      throw new Error(`Unexpected URL: ${req.url}`);
    };

    try {
      const res = await identifyPOST(
        new Request("http://localhost/api/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ images: sampleImages }),
        }),
      );
      assert.equal(res.status, 200);
      const data = AgentIdentifyResponseSchema.parse(await res.json());

      // Wiki references and Commons were scheduled alongside the native iNat query; no sidecar LLM.
      assert.equal(modelTurnIndex, 2);
      assert.deepEqual(wikiQueries, ["法国斗牛犬"]);
      assert.equal(data.identification?.verification.reference_source, "wikimedia_commons");
      assert.equal(data.identification?.verification.reference_images?.length, 3);
      assert.ok(
        data.identification?.verification.reference_images?.every(
          (img) => img.source !== "inaturalist",
        ),
        "Generic iNaturalist dog photo must not appear for French Bulldog",
      );
      assert.ok(
        commonsQueries.every((q) => !q.includes("Canis")),
        `Commons should search breed name rather than generic Canis binomial, got: ${commonsQueries.join(", ")}`,
      );
      assert.ok(commonsQueries[0]?.includes('"French Bulldog"'));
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

  it("collects cultivar text references without using the Wikipedia photo or an extra decision model", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    clearINaturalistCache();
    clearWikipediaCache();
    clearCommonsCache();
    process.env.GEMINI_API_KEY = "test-key-cultivar-regression";
    process.env.MOCK_MODE = "false";

    let modelTurnIndex = 0;
    const replies: Part[][] = [
      [
        { functionCall: { name: "read_skill", args: { skill_id: "plant", reason: "核对植物规范。" } } },
        { functionCall: { name: "lookup_conservation", args: { scientific_name: "Monstera deliciosa", category: "plant", reason: "核对植物名录。" } } },
        {
          functionCall: {
            name: "verify_inaturalist",
            id: "c-monstera",
            args: { query: "Monstera deliciosa", category_hint: "plant", reason: "核验龟背竹" },
          },
        },
      ],
      [
        {
          text: JSON.stringify({
            status: "identified",
            reply_markdown: "判定为泰国星座龟背竹。",
            clarification_questions: [],
            identification: {
              category: "plant",
              common_name: "泰国星座龟背竹",
              scientific_name: "Monstera deliciosa",
              taxonomy: { family: "天南星科 (Araceae)", genus: "龟背竹属 (Monstera)" },
              confidence: 0.94,
              key_visual_features: ["奶油色星点锦斑"],
              risk_notes: "",
              habitat_and_care: "明亮散射光。",
            },
          }),
        },
      ],
      [
        {
          functionCall: {
            name: "lookup_wikipedia",
            id: "c-cultivar-wiki",
            args: {
              preferred_language: "en",
              query_zh: "泰国星座龟背竹",
              query_en: "Monstera deliciosa Thai Constellation",
              reason: "iNaturalist 仅覆盖基础物种龟背竹，需补全栽培品种参考图。",
              prefer_wikipedia_reference: true,
            },
          },
        },
      ],
    ];

    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "generativelanguage.googleapis.com") {
        const res = modelTurn(replies[modelTurnIndex]);
        modelTurnIndex += 1;
        return jsonResponse(res);
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa") {
        return jsonResponse({
          results: [
            {
              id: 122521,
              name: "Monstera deliciosa",
              rank: "species",
              preferred_common_name: "龟背竹",
              default_photo: { medium_url: "https://example.com/plain-monstera.jpg" },
              ancestors: [
                { rank: "kingdom", name: "Plantae", preferred_common_name: "植物界" },
                { rank: "family", name: "Araceae", preferred_common_name: "天南星科" },
                { rank: "genus", name: "Monstera", preferred_common_name: "龟背竹属" },
              ],
            },
          ],
        });
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa/122521") {
        return jsonResponse({
          results: [
            {
              id: 122521,
              name: "Monstera deliciosa",
              rank: "species",
              preferred_common_name: "龟背竹",
              ancestors: [
                { rank: "kingdom", name: "Plantae", preferred_common_name: "植物界" },
                { rank: "family", name: "Araceae", preferred_common_name: "天南星科" },
                { rank: "genus", name: "Monstera", preferred_common_name: "龟背竹属" },
              ],
            },
          ],
        });
      }
      if (url.hostname === "en.wikipedia.org" && url.pathname.includes("/page/summary/")) {
        return jsonResponse({
          type: "standard",
          title: "Monstera deliciosa Thai Constellation",
          extract: "Variegated cultivar of Monstera deliciosa.",
          thumbnail: { source: "https://example.com/thai-constellation.jpg" },
          content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Monstera_deliciosa" } },
        });
      }
      if (url.hostname === "commons.wikimedia.org") {
        return jsonResponse({ batchcomplete: true, query: { pages: [] } });
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    };

    try {
      const res = await identifyPOST(
        new Request("http://localhost/api/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ images: sampleImages }),
        }),
      );
      assert.equal(res.status, 200);
      const data = AgentIdentifyResponseSchema.parse(await res.json());
      assert.equal(modelTurnIndex, 2);
      assert.equal(data.identification?.verification.reference_source, undefined);
      assert.deepEqual(data.identification?.verification.reference_images, []);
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
});

describe("Closed-Loop Expert Chat, Doom-Loop Guard & AbortSignal", () => {
  it("allows Expert Chat to invoke verification tools concurrently while enforcing chat Tool Profile restrictions", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    clearINaturalistCache();
    clearWikipediaCache();
    process.env.GEMINI_API_KEY = "test-key-harness";
    process.env.MOCK_MODE = "false";

    const modelCalls: CapturedModelReq[] = [];
    const replies: Part[][] = [
      // Round 1: Chat agent calls 3 allowed tools + 1 disallowed tool (search_reference_images) concurrently
      [
        {
          functionCall: {
            name: "verify_inaturalist",
            id: "chat-inat",
            args: { query: "Ginkgo biloba", category_hint: "plant", reason: "核查附近银杏观测频次。" },
          },
        },
        {
          functionCall: {
            name: "lookup_conservation",
            id: "chat-cons",
            args: { scientific_name: "Ginkgo biloba", category: "plant", reason: "核查银杏国家保护级别。" },
          },
        },
        {
          functionCall: {
            name: "lookup_wikipedia",
            id: "chat-wiki",
            args: {
              preferred_language: "zh",
              query_zh: "银杏",
              query_en: "Ginkgo biloba",
              reason: "补充银杏百科简介。",
            },
          },
        },
        {
          functionCall: {
            name: "search_reference_images",
            id: "chat-blocked",
            args: { queries: ["Ginkgo biloba"], reason: "试图在 chat profile 中检索图库。" },
          },
        },
      ],
      // Round 2: Duplicate identical verify_inaturalist triggers doom_loop_guard without extra network call
      [
        {
          functionCall: {
            name: "verify_inaturalist",
            id: "chat-dup",
            args: { query: "Ginkgo biloba", category_hint: "plant", reason: "核查附近银杏观测频次。" },
          },
        },
      ],
      // Round 3: Final grounded Markdown reply
      [
        {
          text: "经实时核验：银杏（*Ginkgo biloba*）在附近 100km 有 42 条观测记录，野生种群属于**国家一级**重点保护野生植物。",
        },
      ],
    ];

    let inatFetchCount = 0;
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.hostname === "generativelanguage.googleapis.com") {
        modelCalls.push((await req.json()) as CapturedModelReq);
        return jsonResponse(modelTurn(replies[modelCalls.length - 1]));
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa") {
        inatFetchCount += 1;
        return jsonResponse({
          results: [{ id: 54965, name: "Ginkgo biloba", rank: "species", preferred_common_name: "银杏" }],
        });
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa/54965") {
        return jsonResponse({ results: [{ id: 54965, name: "Ginkgo biloba", rank: "species", ancestors: [] }] });
      }
      if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/observations") {
        return jsonResponse({ total_results: 42 });
      }
      if (url.hostname === "zh.wikipedia.org" && url.pathname.includes("/page/summary/")) {
        return jsonResponse({
          type: "standard",
          title: "银杏",
          extract: "银杏是银杏科银杏属的唯一现存物种，被称为活化石。",
          content_urls: { desktop: { page: "https://zh.wikipedia.org/wiki/银杏" } },
        });
      }
      throw new Error(`Unexpected URL in chat test: ${req.url}`);
    };

    try {
      const res = await chatPOST(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: [{ role: "user", content: "银杏在我们这边常见吗？属于几级保护？维基百科怎么介绍的？" }],
            identificationContext: {
              status: "identified",
              reply_markdown: "已识别为银杏。",
              context: { lat: 39.9, lng: 116.4, locationName: "北京" },
            },
          }),
        }),
      );
      assert.equal(res.status, 200);
      const data = await res.json();

      // Chat profile declared exactly 4 tools (no search_reference_images)
      assert.deepEqual(
        modelCalls[0].tools?.[0].functionDeclarations.map((d) => d.name),
        ["read_skill", "verify_inaturalist", "lookup_conservation", "lookup_wikipedia", "read_wikipedia_sections"],
      );

      // Verify all 4 responses from Round 1 arrived in order: 3 ok + 1 policy blocked
      const r1 = lastToolResponses(modelCalls[1]);
      assert.equal(r1.length, 4);
      assert.equal((r1[0].response?.output as { local_observations_count: number }).local_observations_count, 42);
      assert.equal(
        (r1[1].response?.output as { national_protection: { level: string } }).national_protection.level,
        "国家一级",
      );
      assert.ok((r1[2].response?.output as { summary: string }).summary.includes("活化石"));
      assert.equal((r1[3].response?.error as { code: string }).code, "TOOL_NOT_ALLOWED");

      // Verify Round 2 duplicate call triggered doom_loop_guard with zero extra iNat requests
      assert.equal(inatFetchCount, 1);
      const r2 = lastToolResponses(modelCalls[2]);
      assert.equal((r2[0].response?.output as { already_executed: boolean }).already_executed, true);
      assert.ok(data.pipeline_trace.some((s: { step: string }) => s.step === "doom_loop_guard"));
      assert.ok(data.reply_markdown.includes("国家一级"));
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
      if (originalMock === undefined) delete process.env.MOCK_MODE;
      else process.env.MOCK_MODE = originalMock;
      clearINaturalistCache();
      clearWikipediaCache();
    }
  });

  it("propagates request AbortSignal to stop the agent loop immediately on client cancel", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalMock = process.env.MOCK_MODE;
    process.env.GEMINI_API_KEY = "test-key-harness";
    process.env.MOCK_MODE = "false";

    let fetchCalled = 0;
    globalThis.fetch = async () => {
      fetchCalled += 1;
      throw new Error("Should not call upstream after abort");
    };

    try {
      const controller = new AbortController();
      const req = new Request("http://localhost/api/identify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ images: sampleImages }),
        signal: controller.signal,
      });
      // Read body first would fail if aborted before request.json(), so abort cleanly via custom wrapper
      const preParsedReq = {
        json: async () => {
          controller.abort();
          return { images: sampleImages };
        },
        signal: controller.signal,
      } as unknown as Request;

      const res = await identifyPOST(preParsedReq);
      assert.equal(res.status, 499);
      const data = await res.json();
      assert.equal(data.code, "REQUEST_ABORTED");
      assert.equal(fetchCalled, 0);
      void req;
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalKey;
      if (originalMock === undefined) delete process.env.MOCK_MODE;
      else process.env.MOCK_MODE = originalMock;
    }
  });
});
