import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GenerateContentResponse } from "@google/genai";
import {
  computeChatContextUsage,
  ESTIMATED_IMAGE_TOKENS,
  estimateTextTokens,
  formatTokenCount,
  formatUsagePercent,
  GEMMA_4_CONTEXT_WINDOW,
} from "../lib/context-window";
import {
  buildChatContents,
  extractThoughtAndAnswer,
  extractTokenUsage,
  GenAIServiceError,
} from "../lib/genai";
import {
  clearINaturalistCache,
  verifyWithINaturalist,
} from "../lib/inaturalist";
import {
  detectImageExifPresence,
  extractImageExif,
  mergePhotoExifContext,
  type PreparedPhoto,
} from "../lib/image-utils";
import {
  resolveMockChatResponse,
  resolveMockIdentifyResponse,
} from "../lib/mock-data";
import {
  enforceSafetyAndConfidenceRules,
  safeParseIdentifyAnswer,
} from "../lib/safe-json";
import {
  AgentIdentifyResponseSchema,
  ChatRequestSchema,
  IdentifyRequestSchema,
  MAX_CHAT_HISTORY,
} from "../lib/schema";
import {
  buildSkillCatalogPrompt,
  listSkillMetadata,
  MAX_ACTIVE_SKILLS,
  readSkill,
} from "../lib/skills";
import {
  clearWikipediaCache,
  isDomesticatedSpecies,
  lookupWikipediaSummary,
} from "../lib/wikipedia";
import { toSimplifiedChinese } from "../lib/zh-simplify";
import { cleanLatexNotation } from "../lib/text-sanitize";

describe("extractThoughtAndAnswer", () => {
  it("isolates thought parts from answer parts strictly", () => {
    const fakeResponse = {
      candidates: [
        {
          finishReason: "STOP",
          content: {
            parts: [
              { thought: true, text: "先对比叶脉与窗孔特征..." },
              { thought: true, text: "再排查近缘物种姬龟背。" },
              { thought: false, text: '{"status":"identified",' },
              { text: '"reply_markdown":"龟背竹"}' },
            ],
          },
        },
      ],
    } as unknown as GenerateContentResponse;

    const extracted = extractThoughtAndAnswer(fakeResponse);
    assert.equal(
      extracted.thinkingText,
      "先对比叶脉与窗孔特征...\n再排查近缘物种姬龟背。",
    );
    assert.equal(
      extracted.answerText,
      '{"status":"identified","reply_markdown":"龟背竹"}',
    );
  });

  it("falls back to response.text when parts array is empty", () => {
    const fakeResponse = {
      candidates: [{ finishReason: "STOP", content: { parts: [] } }],
      text: '{"status":"not_organism","reply_markdown":"非生物"}',
    } as unknown as GenerateContentResponse;

    const extracted = extractThoughtAndAnswer(fakeResponse);
    assert.equal(extracted.thinkingText, "");
    assert.equal(
      extracted.answerText,
      '{"status":"not_organism","reply_markdown":"非生物"}',
    );
  });

  it("throws 422 GenAIServiceError on SAFETY finishReason", () => {
    const fakeResponse = {
      candidates: [{ finishReason: "SAFETY", content: { parts: [] } }],
    } as unknown as GenerateContentResponse;

    assert.throws(
      () => extractThoughtAndAnswer(fakeResponse),
      (err: unknown) =>
        err instanceof GenAIServiceError && err.httpStatus === 422,
    );
  });
});

describe("safeParseIdentifyAnswer & safety redlines", () => {
  it("Layer 1: parses direct valid JSON", () => {
    const raw = JSON.stringify({
      status: "identified",
      reply_markdown: "银杏叶片呈扇形。",
      clarification_questions: [],
      identification: {
        category: "plant",
        common_name: "银杏",
        scientific_name: "Ginkgo biloba",
        taxonomy: { family: "银杏科", genus: "银杏属" },
        confidence: 0.95,
        key_visual_features: ["扇形叶片", "二叉分枝叶脉"],
        risk_notes: "叶片安全，但种皮汁液略致敏。",
        habitat_and_care: "喜光耐寒。",
      },
    });

    const outcome = safeParseIdentifyAnswer(raw);
    assert.equal(outcome.layer, "direct");
    assert.equal(outcome.parsed.identification?.common_name, "银杏");
    assert.equal(outcome.parsed.degraded, undefined);
  });

  it("Layer 2 & 3: extracts fenced JSON with braces inside strings and fills missing defaults", () => {
    const raw = [
      "下面是识别 JSON：",
      "```json",
      "{",
      '  "status": "identified",',
      '  "reply_markdown": "包含花括号示例 {test} 的描述",',
      '  "identification": {',
      '    "category": "fungi",',
      '    "common_name": "红菇属样本",',
      '    "scientific_name": "Russula emetica",',
      '    "confidence": 0.62,',
      '    "risk_notes": ""',
      "  }",
      "}",
      "```",
    ].join("\n");

    const outcome = safeParseIdentifyAnswer(raw);
    assert.equal(outcome.layer, "extracted");
    assert.equal(outcome.parsed.identification?.common_name, "红菇属样本");

    const guarded = enforceSafetyAndConfidenceRules(outcome.parsed);
    // Fungi precautions stay explicit without assigning a safety grade.
    assert.equal("safety_alert" in guarded.identification!, false);
    assert.ok(
      guarded.identification?.risk_notes?.includes("无法作为可食用依据"),
    );
    // Confidence < 0.75 forces needs_more_info and injects clarification questions
    assert.equal(guarded.status, "needs_more_info");
    assert.ok(guarded.clarification_questions.length >= 1);
  });

  it("degrades cleanly to reply_markdown when answer is plain non-JSON prose", () => {
    const outcome = safeParseIdentifyAnswer("这是一段没有 JSON 的纯文字分析。");
    assert.equal(outcome.layer, "degraded");
    assert.equal(outcome.parsed.degraded, true);
    assert.equal(
      outcome.parsed.reply_markdown,
      "这是一段没有 JSON 的纯文字分析。",
    );
  });
});

describe("verifyWithINaturalist", () => {
  it("verifies taxon, fetches nearby count, and hits 1h cache on repeat", async () => {
    clearINaturalistCache();
    let fetchCalls = 0;

    const mockFetch = (async (input: string | URL | Request) => {
      fetchCalls += 1;
      const url = String(input);
      if (url.includes("/v1/taxa?")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 122522,
                name: "Monstera deliciosa",
                preferred_common_name: "龟背竹",
                wikipedia_url: "https://zh.wikipedia.org/wiki/Monstera",
                default_photo: {
                  medium_url: "https://example.com/monstera.jpg",
                },
                conservation_status: { status: "LC" },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/observations")) {
        return new Response(JSON.stringify({ total_results: 42 }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const first = await verifyWithINaturalist(
      "Monstera deliciosa",
      { lat: 30.25, lng: 120.16 },
      mockFetch,
    );
    assert.equal(first.verified, true);
    if (first.verified) {
      assert.equal(first.taxon_id, 122522);
      assert.equal(first.local_observations_count, 42);
      assert.equal(first.cached, false);
    }
    const callsAfterFirst = fetchCalls;

    const second = await verifyWithINaturalist(
      "Monstera deliciosa",
      { lat: 30.25, lng: 120.16 },
      mockFetch,
    );
    assert.equal(second.verified, true);
    if (second.verified) {
      assert.equal(second.cached, true);
    }
    assert.equal(fetchCalls, callsAfterFirst);
  });

  it("degrades gracefully without throwing when fetch rejects", async () => {
    clearINaturalistCache();
    const failingFetch = (async () => {
      throw new Error("Network timeout");
    }) as unknown as typeof fetch;

    const result = await verifyWithINaturalist(
      "Amanita muscaria",
      undefined,
      failingFetch,
    );
    assert.deepEqual(result, {
      verified: false,
      reason: "timeout_or_error",
    });
  });
});

describe("mock scenarios schema compliance", () => {
  it("validates all three built-in mock scenarios against AgentIdentifyResponseSchema", () => {
    const dummyBase64 = Buffer.from("fake-image-bytes").toString("base64");
    for (const scenario of ["identified", "needs_more_info", "danger"] as const) {
      const req = IdentifyRequestSchema.parse({
        images: [{ mimeType: "image/jpeg", data: dummyBase64 }],
        mockScenario: scenario,
      });
      const res = resolveMockIdentifyResponse(req);
      const checked = AgentIdentifyResponseSchema.safeParse(res);
      assert.equal(
        checked.success,
        true,
        `Scenario ${scenario} failed schema check`,
      );
    }
  });
});

describe("context window & token usage accounting", () => {
  it("extracts exact usageMetadata when provided by Gemma 4 response", () => {
    const fakeResponse = {
      usageMetadata: {
        promptTokenCount: 1500,
        candidatesTokenCount: 420,
        thoughtsTokenCount: 880,
        totalTokenCount: 2800,
      },
    } as unknown as GenerateContentResponse;

    const usage = extractTokenUsage(fakeResponse);
    assert.equal(usage.prompt_tokens, 1500);
    assert.equal(usage.candidates_tokens, 420);
    assert.equal(usage.thoughts_tokens, 880);
    assert.equal(usage.total_tokens, 2800);
    assert.equal(usage.context_window, GEMMA_4_CONTEXT_WINDOW);
    assert.equal(usage.estimated, false);
  });

  it("falls back to text token estimation when usageMetadata is missing", () => {
    const fakeResponse = {} as unknown as GenerateContentResponse;
    const usage = extractTokenUsage(
      fakeResponse,
      "这是关于龟背竹的问题",
      "Monstera deliciosa belongs to Araceae.",
    );
    assert.equal(usage.estimated, true);
    assert.ok(usage.prompt_tokens > 0);
    assert.ok(usage.candidates_tokens > 0);
    assert.equal(
      usage.total_tokens,
      usage.prompt_tokens + usage.candidates_tokens,
    );
  });

  it("formats token counts and percentages cleanly across ranges", () => {
    assert.equal(estimateTextTokens(""), 0);
    assert.equal(formatTokenCount(842), "842");
    assert.equal(formatTokenCount(3620), "3.6K");
    assert.equal(formatTokenCount(262_144), "256K");
    assert.equal(formatUsagePercent(0, 262_144), "0%");
    assert.equal(formatUsagePercent(100, 262_144), "<0.1%");
    assert.equal(formatUsagePercent(3620, 262_144), "1.4%");
    assert.equal(formatUsagePercent(52_429, 262_144), "20%");
  });
});

describe("progressive domain skill disclosure", () => {
  it("exposes metadata without full instructions in the initial catalog", () => {
    const metadata = listSkillMetadata();
    assert.deepEqual(metadata.map((skill) => skill.id), ["animal", "fungi", "insect", "plant"]);
    for (const skill of metadata) {
      assert.deepEqual(Object.keys(skill).sort(), ["description", "id", "title"]);
      assert.ok(skill.description.length > 0);
      assert.ok(!buildSkillCatalogPrompt().includes(readSkill(skill.id).body));
    }
    assert.equal(MAX_ACTIVE_SKILLS, 4);
  });

  it("keeps pet and consumption safety in every domain's full instructions", () => {
    for (const { id } of listSkillMetadata()) {
      assert.ok(readSkill(id).body.includes("宠物应急处置"));
      assert.ok(readSkill(id).body.includes("图像识别不能作为可食用或入药依据"));
    }
  });

  it("labels mock Skill disclosure explicitly and keeps response schema compliance", () => {
    const req = IdentifyRequestSchema.parse({
      images: [{ mimeType: "image/jpeg", data: Buffer.from("fake-image-bytes").toString("base64") }],
      mockScenario: "danger",
    });
    const res = resolveMockIdentifyResponse(req);
    assert.equal(AgentIdentifyResponseSchema.safeParse(res).success, true);
    assert.deepEqual(res.pipeline_trace.slice(0, 2).map((step) => step.step), [
      "skill_catalog", "skill_load",
    ]);
    assert.ok(res.pipeline_trace[1].detail.includes("MOCK_MODE"));
    assert.ok(res.active_skills?.some((skill) => skill.id === "fungi"));
  });
});

describe("Wikipedia breed & cultivar enrichment", () => {
  it("detects domesticated species accurately", () => {
    assert.equal(isDomesticatedSpecies("Canis lupus familiaris"), true);
    assert.equal(isDomesticatedSpecies("  felis catus "), true);
    assert.equal(isDomesticatedSpecies("Monstera deliciosa"), false);
    assert.equal(isDomesticatedSpecies("Amanita muscaria"), false);
  });

  it("looks up breed summary, hits 1h cache, and falls back via OpenSearch on 404", async () => {
    clearWikipediaCache();
    let calls = 0;

    const mockFetch = (async (input: string | URL | Request) => {
      calls += 1;
      const url = String(input);
      if (url.includes("/page/summary/%E6%B3%95%E5%9B%BD%E6%96%97%E7%89%9B%E7%8A%AC")) {
        return new Response(
          JSON.stringify({
            type: "standard",
            title: "法国斗牛犬",
            thumbnail: { source: "https://upload.wikimedia.org/frenchie.jpg" },
            content_urls: {
              desktop: { page: "https://zh.wikipedia.org/wiki/法国斗牛犬" },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/page/summary/%E6%B3%95%E6%96%97")) {
        return new Response("Not found", { status: 404 });
      }
      if (url.includes("action=opensearch")) {
        return new Response(JSON.stringify(["法斗", ["法国斗牛犬"]]), {
          status: 200,
        });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const first = await lookupWikipediaSummary("法国斗牛犬", mockFetch);
    assert.equal(first.found, true);
    if (first.found) {
      assert.equal(first.title, "法国斗牛犬");
      assert.equal(
        first.reference_image_url,
        "https://upload.wikimedia.org/frenchie.jpg",
      );
      assert.equal(first.cached, false);
    }
    const callsAfterFirst = calls;

    const cachedHit = await lookupWikipediaSummary("法国斗牛犬", mockFetch);
    assert.equal(cachedHit.found, true);
    if (cachedHit.found) {
      assert.equal(cachedHit.cached, true);
    }
    assert.equal(calls, callsAfterFirst);

    const viaSearch = await lookupWikipediaSummary("法斗", mockFetch);
    assert.equal(viaSearch.found, true);
    if (viaSearch.found) {
      assert.equal(viaSearch.title, "法国斗牛犬");
    }
  });

  it("degrades gracefully without throwing when Wikipedia fetch fails", async () => {
    clearWikipediaCache();
    const failingFetch = (async () => {
      throw new Error("Connection reset");
    }) as unknown as typeof fetch;

    const result = await lookupWikipediaSummary("波士顿梗", failingFetch);
    assert.equal(result.found, false);
    if (!result.found) assert.equal(result.reason, "network_error");
  });
});

describe("EXIF consent gating", () => {
  it("excludes photo EXIF time and GPS unless allowExif is explicitly true", () => {
    const samplePhotos: PreparedPhoto[] = [
      {
        id: "p1",
        fileName: "dog.jpg",
        mimeType: "image/jpeg",
        base64: "ZmFrZQ==",
        previewUrl: "data:image/jpeg;base64,ZmFrZQ==",
        thumbnailDataUrl: "data:image/jpeg;base64,ZmFrZQ==",
        sizeBytes: 4,
        hasExifTime: true,
        hasExifGps: true,
        exif: {
          capturedAt: "2026-12-01T10:00:00.000Z",
          lat: 30.25,
          lng: 120.16,
        },
      },
    ];

    const denied = mergePhotoExifContext(samplePhotos, "家里客厅", false);
    assert.deepEqual(denied, {
      capturedAt: undefined,
      lat: undefined,
      lng: undefined,
      locationName: "家里客厅",
    });

    const deniedDefault = mergePhotoExifContext(samplePhotos, "");
    assert.equal(deniedDefault, undefined);

    const approved = mergePhotoExifContext(samplePhotos, "家里客厅", true);
    assert.deepEqual(approved, {
      capturedAt: "2026-12-01T10:00:00.000Z",
      lat: 30.25,
      lng: 120.16,
      locationName: "家里客厅",
    });
  });

  it("extracts both DateTimeOriginal and GPS coordinates from real JPEG EXIF binary", async () => {
    const tiff = Buffer.alloc(178);
    // Big-endian TIFF header
    tiff.write("MM", 0, "ascii");
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);

    // IFD0 at 8 (2 entries -> 30 bytes, ends at 38)
    tiff.writeUInt16BE(2, 8);
    // ExifIFDPointer (0x8769) -> offset 38
    tiff.writeUInt16BE(0x8769, 10);
    tiff.writeUInt16BE(4, 12);
    tiff.writeUInt32BE(1, 14);
    tiff.writeUInt32BE(38, 18);
    // GPSInfoIFDPointer (0x8825) -> offset 76
    tiff.writeUInt16BE(0x8825, 22);
    tiff.writeUInt16BE(4, 24);
    tiff.writeUInt32BE(1, 26);
    tiff.writeUInt32BE(76, 30);
    tiff.writeUInt32BE(0, 34);

    // ExifIFD at 38 (1 entry -> 18 bytes, ends at 56)
    tiff.writeUInt16BE(1, 38);
    tiff.writeUInt16BE(0x9003, 40);
    tiff.writeUInt16BE(2, 42);
    tiff.writeUInt32BE(20, 44);
    tiff.writeUInt32BE(56, 48);
    tiff.writeUInt32BE(0, 52);
    tiff.write("2026:12:01 15:30:00\0", 56, "ascii");

    // GPSIFD at 76 (4 entries -> 54 bytes, ends at 130)
    tiff.writeUInt16BE(4, 76);
    // GPSLatitudeRef = "N\0"
    tiff.writeUInt16BE(0x0001, 78);
    tiff.writeUInt16BE(2, 80);
    tiff.writeUInt32BE(2, 82);
    tiff.write("N\0\0\0", 86, "ascii");
    // GPSLatitude -> offset 130 (30 deg, 15 min, 0 sec = 30.25)
    tiff.writeUInt16BE(0x0002, 90);
    tiff.writeUInt16BE(5, 92);
    tiff.writeUInt32BE(3, 94);
    tiff.writeUInt32BE(130, 98);
    // GPSLongitudeRef = "E\0"
    tiff.writeUInt16BE(0x0003, 102);
    tiff.writeUInt16BE(2, 104);
    tiff.writeUInt32BE(2, 106);
    tiff.write("E\0\0\0", 110, "ascii");
    // GPSLongitude -> offset 154 (120 deg, 9 min, 36 sec = 120.16)
    tiff.writeUInt16BE(0x0004, 114);
    tiff.writeUInt16BE(5, 116);
    tiff.writeUInt32BE(3, 118);
    tiff.writeUInt32BE(154, 122);
    tiff.writeUInt32BE(0, 126);

    // Rationals at 130 & 154
    const writeRat = (offset: number, num: number, den: number) => {
      tiff.writeUInt32BE(num, offset);
      tiff.writeUInt32BE(den, offset + 4);
    };
    writeRat(130, 30, 1);
    writeRat(138, 15, 1);
    writeRat(146, 0, 1);
    writeRat(154, 120, 1);
    writeRat(162, 9, 1);
    writeRat(170, 36, 1);

    const exifHeader = Buffer.from("Exif\0\0", "ascii");
    const app1Len = Buffer.alloc(2);
    app1Len.writeUInt16BE(2 + exifHeader.length + tiff.length, 0);
    const jpegBytes = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
      app1Len,
      exifHeader,
      tiff,
      Buffer.from([0xff, 0xd9]),
    ]);

    const file = new File([jpegBytes], "sample.jpg", { type: "image/jpeg" });
    const presence = await detectImageExifPresence(file);
    assert.equal(presence.hasTime, true);
    assert.equal(presence.hasGps, true);

    const parsed = await extractImageExif(file);
    assert.ok(parsed.capturedAt);
    assert.equal(parsed.lat, 30.25);
    assert.equal(parsed.lng, 120.16);
  });
});

describe("Simplified Chinese normalization for Wikipedia", () => {
  it("converts Traditional Chinese titles and extracts to Simplified Chinese and requests zh-cn", async () => {
    assert.equal(toSimplifiedChinese("鬥牛犬類"), "斗牛犬类");

    clearWikipediaCache();
    let seenAcceptLang = "";

    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenAcceptLang = headers.get("Accept-Language") ?? "";
      return new Response(
        JSON.stringify({
          type: "standard",
          title: "鬥牛犬類",
          displaytitle: "<span class=\"mw-page-title-main\">鬥牛犬類</span>",
          extract: "鬥牛犬是一種常見的犬類品種，性格溫順。",
          thumbnail: { source: "https://upload.wikimedia.org/bulldog.jpg" },
          content_urls: {
            desktop: { page: "https://zh.wikipedia.org/wiki/%E9%AC%A5%E7%89%9B%E7%8A%AC%E9%A1%9E" },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const res = await lookupWikipediaSummary("斗牛犬类", mockFetch);
    assert.equal(seenAcceptLang, "zh-cn");
    assert.equal(res.found, true);
    if (res.found) {
      assert.equal(res.title, "斗牛犬类");
      assert.equal("extract" in res, false);
      assert.ok(res.wikipedia_url.startsWith("https://zh.wikipedia.org/zh-cn/"));
    }
  });
});

describe("Multimodal expert chat schema and accounting", () => {
  it("accepts text+photo and photo-only chat messages while enforcing empty/max-image bounds", () => {
    const imgBase64 = Buffer.from("chat-image").toString("base64");

    const textAndPhoto = ChatRequestSchema.safeParse({
      messages: [
        {
          role: "user",
          content: "请看这一张叶背",
          images: [{ mimeType: "image/jpeg", data: imgBase64 }],
        },
      ],
    });
    assert.equal(textAndPhoto.success, true);

    const photoOnly = ChatRequestSchema.safeParse({
      messages: [
        {
          role: "user",
          content: "",
          images: [{ mimeType: "image/png", data: imgBase64 }],
        },
      ],
    });
    assert.equal(photoOnly.success, true);

    const emptyBoth = ChatRequestSchema.safeParse({
      messages: [{ role: "user", content: "   " }],
    });
    assert.equal(emptyBoth.success, false);

    const tooManyTotalImages = ChatRequestSchema.safeParse({
      messages: [
        {
          role: "user",
          content: "第一组",
          images: [
            { mimeType: "image/jpeg", data: imgBase64 },
            { mimeType: "image/jpeg", data: imgBase64 },
            { mimeType: "image/jpeg", data: imgBase64 },
          ],
        },
        {
          role: "user",
          content: "第二组",
          images: [
            { mimeType: "image/jpeg", data: imgBase64 },
            { mimeType: "image/jpeg", data: imgBase64 },
            { mimeType: "image/jpeg", data: imgBase64 },
          ],
        },
        {
          role: "user",
          content: "第三组",
          images: [{ mimeType: "image/jpeg", data: imgBase64 }],
        },
      ],
      identificationContext: {
        status: "identified",
        reply_markdown: "龟背竹",
        images: [
          { mimeType: "image/jpeg", data: imgBase64 },
          { mimeType: "image/jpeg", data: imgBase64 },
          { mimeType: "image/jpeg", data: imgBase64 },
        ],
      },
    });
    assert.equal(tooManyTotalImages.success, false);
  });

  it("accounts for chat images, specimen images, and places Turn 0 visual context in buildChatContents", () => {
    const imgBase64 = Buffer.from("chat-image").toString("base64");
    const specimenBase64 = Buffer.from("specimen-image").toString("base64");
    const req = ChatRequestSchema.parse({
      messages: [
        {
          role: "user",
          content: "和我本轮识别的植物是同一种吗？",
          images: [
            { mimeType: "image/jpeg", data: imgBase64 },
            { mimeType: "image/jpeg", data: imgBase64 },
          ],
        },
      ],
      identificationContext: {
        status: "identified",
        reply_markdown: "龟背竹",
        images: [{ mimeType: "image/jpeg", data: specimenBase64 }],
      },
    });

    const built = buildChatContents({
      messages: req.messages,
      identificationContext: req.identificationContext,
    });
    assert.equal(built.contents.length, 3);
    assert.equal(built.contents[0]?.role, "user");
    assert.equal(built.contents[0]?.parts?.[0]?.inlineData?.data, specimenBase64);
    assert.equal(built.contents[1]?.role, "model");
    assert.equal(built.contents[2]?.role, "user");
    assert.equal(built.contents[2]?.parts?.[0]?.inlineData?.data, imgBase64);
    assert.equal(built.totalImages, 3);

    const mockRes = resolveMockChatResponse(req);
    assert.ok(mockRes.reply_markdown.includes("2 张照片"));
    assert.ok(mockRes.reply_markdown.includes("1 张原始样本照片"));
    assert.ok((mockRes.usage?.prompt_tokens ?? 0) >= 3 * ESTIMATED_IMAGE_TOKENS);

    const idleUsage = computeChatContextUsage({
      result: null,
      messages: [],
      draftInput: "",
      draftImageCount: 0,
      specimenImageCount: 0,
    });
    assert.equal(idleUsage.total_tokens, 0);

    const baseUsage = computeChatContextUsage({
      result: null,
      messages: [{ role: "user", content: "hi" }],
      draftInput: "",
      draftImageCount: 0,
      specimenImageCount: 0,
    });
    const withDraftImgUsage = computeChatContextUsage({
      result: null,
      messages: [{ role: "user", content: "hi" }],
      draftInput: "",
      draftImageCount: 2,
      specimenImageCount: 1,
    });
    assert.equal(
      withDraftImgUsage.total_tokens - baseUsage.total_tokens,
      3 * ESTIMATED_IMAGE_TOKENS,
    );
  });

  it("supports up to MAX_CHAT_HISTORY (100) long messages while keeping the initial report and photos pinned in Turn 0", () => {
    assert.equal(MAX_CHAT_HISTORY, 100);
    const specimenBase64 = Buffer.from("specimen-image").toString("base64");
    const longAssistantText = "详细形态解析：".repeat(800); // > 4000 chars
    const messages100 = Array.from({ length: 100 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: i === 1 ? longAssistantText : `第 ${i + 1} 条对话消息`,
    }));

    const parsed100 = ChatRequestSchema.safeParse({
      messages: messages100,
      identificationContext: {
        status: "identified",
        reply_markdown: "初始辨识完整报告正文：确认物种为法国斗牛犬。",
        images: [{ mimeType: "image/jpeg", data: specimenBase64 }],
      },
    });
    assert.equal(parsed100.success, true);

    const parsed101 = ChatRequestSchema.safeParse({
      messages: [...messages100, { role: "user", content: "第 101 条" }],
    });
    assert.equal(parsed101.success, false);

    if (parsed100.success) {
      const built = buildChatContents({
        messages: parsed100.data.messages,
        identificationContext: parsed100.data.identificationContext,
      });
      // Turn 0 (specimen photos + initial report) + Turn 1 (model ack) + 100 chat messages
      assert.equal(built.contents.length, 102);
      const turn0Text = built.contents[0]?.parts?.find((p) => "text" in p)?.text ?? "";
      assert.ok(turn0Text.includes("初始辨识完整报告正文：确认物种为法国斗牛犬。"));
      assert.equal(built.contents[0]?.parts?.[0]?.inlineData?.data, specimenBase64);
    }
  });
});

describe("cleanLatexNotation", () => {
  it("normalizes checkmarks in prose and math while preserving code examples", () => {
    for (const [input, expected] of [
      [String.raw`较大 \checkmark`, "较大 ✓"],
      [String.raw`较少 \\checkmark`, "较少 ✓"],
      [String.raw`$\checkmark$`, "✓"],
      [String.raw`\(\checkmark\)`, "✓"],
      [String.raw`\[\checkmark\]`, "✓"],
      [String.raw`\textbf{\checkmark}`, "**✓**"],
      [String.raw`\checkmark正确`, "✓正确"],
      [String.raw`\checkmarking`, String.raw`\checkmarking`],
      ["已经是 ✓", "已经是 ✓"],
    ]) {
      assert.equal(cleanLatexNotation(input), expected);
    }
    const code = ["`\\checkmark`", "```latex", "\\checkmark", "```"].join("\n");
    assert.equal(cleanLatexNotation(code), code);
  });

  it("removes accidental dollar delimiters and LaTeX macros while keeping currency and code spans intact", () => {
    const sample =
      "判定结果： $\\text{一致}$\n物种： 樱花 $\\rightarrow$ 染井樱 (Prunus x yedoensis) 置信度： $\\text{99\\%}$ (近景细节已补全)";
    assert.equal(
      cleanLatexNotation(sample),
      "判定结果： 一致\n物种： 樱花 → 染井樱 (Prunus x yedoensis) 置信度： 99% (近景细节已补全)",
    );

    assert.equal(
      cleanLatexNotation("适宜温度 $15\\sim 25^\\circ\\text{C}$，置信度 $\\ge 75\\%$，孢子长约 $8\\,\\mu\\text{m}$。"),
      "适宜温度 15~25°C，置信度 ≥ 75%，孢子长约 8 μm。",
    );

    assert.equal(
      cleanLatexNotation("警告：$\\textbf{剧毒}$ 物种，比例 \\(2 \\times 3\\)。"),
      "警告：**剧毒** 物种，比例 2 × 3。",
    );

    assert.equal(
      cleanLatexNotation("市场售价约 $10 到 $20 美元，代码示例 `x = $a` 不改动。"),
      "市场售价约 $10 到 $20 美元，代码示例 `x = $a` 不改动。",
    );

    for (const [hybridRaw, expected] of [
      [String.raw`Prunus $\times\ yedoensis`, "Prunus × yedoensis"],
      [String.raw`Prunus $\times\ yedoensis$`, "Prunus × yedoensis"],
      [String.raw`Prunus $\times$ yedoensis`, "Prunus × yedoensis"],
      [String.raw`Prunus \times\ yedoensis`, "Prunus × yedoensis"],
    ]) {
      assert.equal(cleanLatexNotation(hybridRaw), expected);
    }
  });
});
