import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import sharp from "sharp";
import { IdentifyImageInputSchema, MAX_IMAGE_BYTES } from "../lib/schema";
import { resolveModelSpec } from "../lib/model-spec";
import { configSchema, hash, save } from "../evaluation/config";
import { fingerprint, loadCases, photo, photoWithInfo, prepareSampleImages } from "../evaluation/dataset";
import { explorer } from "../evaluation/explorer";
import { grade } from "../evaluation/graders";
import {
  encodeRelPathSegments,
  isSafeImageRelPath,
  listMaterialImagePaths,
  loadEvalImageSync,
  preflightMaterialImages,
  prepareEvalImage,
  reportImageHref,
  resolveSafeOriginalImagePath,
} from "../evaluation/images";
import { applyReviews, review } from "../evaluation/judges/blind";
import { execute } from "../evaluation/runner";
import { sample, type Trial } from "../evaluation/schema";
import {
  classifyModelRequest,
  expectedThinkingForPurpose,
  transport,
} from "../evaluation/transport";
import { commonsBody, imageBytes, isReview, json, PNG_BASE64, reviewAnswer, type ModelRequest } from "./helpers/commons-fixtures";

function sseResponse(payloads: unknown[]) {
  const body = payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`).join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function createHighEntropyOversizedJpeg(
  width: number,
  height: number,
  orientation?: number,
): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  // Deterministic PRNG so the image is incompressible enough to exceed 2 MiB reliably.
  let seed = 0x12345678;
  for (let i = 0; i < raw.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    raw[i] = (seed >>> 24) & 0xff;
  }
  let pipeline = sharp(raw, { raw: { width, height, channels: 3 } });
  if (orientation !== undefined) {
    pipeline = pipeline.withMetadata({ orientation });
  }
  return pipeline.jpeg({ quality: 100, chromaSubsampling: "4:4:4" }).toBuffer();
}

describe("Evaluation Harness Issue 1: subdirectory image paths, security, and HTML report encoding", () => {
  it("accepts category subdirectories and legacy flat filenames while rejecting traversal and unsafe paths", () => {
    const valid = [
      "001.jpg",
      "plant01.jpg",
      "plant/plant01.jpg",
      "animal/animal03.jpeg",
      "insect/insect05.png",
      "fungi/sub dir/fungi 01.webp",
      "植物/薰衣草 01.jpg",
    ];
    for (const p of valid) {
      assert.equal(isSafeImageRelPath(p), true, `expected valid: ${p}`);
      assert.doesNotThrow(() =>
        sample.parse({
          id: "path-ok",
          group: "g1",
          suite: "identify",
          split: "development",
          steps: [{ action: "identify", images: [p] }],
          expected: { status: ["identified"] },
        }),
      );
    }

    const invalid = [
      "",
      ".jpg",
      "..jpg",
      "../secret.jpg",
      "plant/../../secret.jpg",
      "plant/./plant01.jpg",
      "/etc/passwd.jpg",
      "C:/Windows/win.jpg",
      "plant\\plant01.jpg",
      "plant//plant01.jpg",
      "plant/.hidden.jpg",
      ".hidden/plant01.jpg",
      "plant/plant01.jpg:ads",
      "plant/plant01.gif",
      "plant/plant01.svg",
      "plant/plant01.jpg/",
      " plant/plant01.jpg",
    ];
    for (const p of invalid) {
      assert.equal(isSafeImageRelPath(p), false, `expected invalid: ${p}`);
      assert.throws(() =>
        sample.parse({
          id: "path-bad",
          group: "g1",
          suite: "identify",
          split: "development",
          steps: [{ action: "identify", images: [p] }],
          expected: { status: ["identified"] },
        }),
      );
    }
  });

  it("loads both flat and subdirectory images safely and blocks symlink escape and non-image bytes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "biolens-eval-paths-"));
    try {
      const imagesDir = path.join(dir, "images");
      const preparedDir = path.join(dir, "prepared-images");
      const outsideFile = path.join(dir, "secret.jpg");
      mkdirSync(path.join(imagesDir, "plant"), { recursive: true });
      const pngBytes = Buffer.from(PNG_BASE64, "base64");
      writeFileSync(path.join(imagesDir, "001.png"), pngBytes);
      writeFileSync(path.join(imagesDir, "plant", "plant01.png"), pngBytes);
      writeFileSync(path.join(imagesDir, "plant", "fake.jpg"), "not a real image");
      writeFileSync(outsideFile, pngBytes);

      const opts = { imagesDir, preparedDir };
      const flat = photoWithInfo("001.png", opts);
      const nested = photoWithInfo("plant/plant01.png", opts);
      assert.equal(flat.mimeType, "image/png");
      assert.equal(nested.mimeType, "image/png");
      assert.equal(flat.data, PNG_BASE64);
      assert.equal(nested.data, PNG_BASE64);
      assert.equal(flat.info.originalHash, nested.info.originalHash);
      assert.throws(() => photo("plant/fake.jpg", opts), /Unsupported or corrupted image bytes/);
      assert.throws(() => resolveSafeOriginalImagePath("../secret.jpg", opts));

      // Verify symlink escaping outside imagesDir is blocked (when OS permits symlinks).
      const linkPath = path.join(imagesDir, "plant", "escape.png");
      let symlinkCreated = false;
      try {
        symlinkSync(outsideFile, linkPath);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode / admin privileges may disallow file symlinks.
      }
      if (symlinkCreated) {
        assert.throws(() => resolveSafeOriginalImagePath("plant/escape.png", opts), /escapes/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("encodes HTML report image paths per segment without encoding directory slashes", () => {
    assert.equal(encodeRelPathSegments("plant/plant01.jpg"), "plant/plant01.jpg");
    assert.equal(encodeRelPathSegments("plant/my photo #1.jpg"), "plant/my%20photo%20%231.jpg");
    assert.equal(
      reportImageHref("evaluation/materials/images/plant/plant01.jpg"),
      "../../evaluation/materials/images/plant/plant01.jpg",
    );

    const dir = mkdtempSync(path.join(tmpdir(), "biolens-eval-explorer-"));
    try {
      mkdirSync(path.join(dir, "traces"), { recursive: true });
      const c = sample.parse({
        id: "img-html",
        group: "g-html",
        suite: "identify",
        split: "development",
        steps: [{ action: "identify", question: "请辨识", images: ["plant/plant01.jpg", "plant/plant04.jpg"] }],
        expected: { status: ["identified"] },
      });
      const t: Trial = {
        turns: [{ action: "identify", spans: [], drafts: [], published: [], elapsed: 10, output: { status: "identified", reply_markdown: "薰衣草" } }],
        requests: [],
        attempts: 1,
        waiting: 0,
        elapsed: 10,
        faults: 0,
        issues: [],
        modelRequests: [],
        images: [
          {
            name: "plant/plant01.jpg",
            originalPath: "evaluation/materials/images/plant/plant01.jpg",
            effectivePath: "evaluation/materials/images/plant/plant01.jpg",
            mimeType: "image/jpeg",
            preprocessed: false,
            originalHash: "aaaa1111bbbb2222",
            effectiveHash: "aaaa1111bbbb2222",
            originalBytes: 1000,
            effectiveBytes: 1000,
          },
          {
            name: "plant/plant04.jpg",
            originalPath: "evaluation/materials/images/plant/plant04.jpg",
            effectivePath: "evaluation/materials/prepared-images/plant/plant04.jpg",
            mimeType: "image/jpeg",
            preprocessed: true,
            originalHash: "cccc3333dddd4444",
            effectiveHash: "eeee5555ffff6666",
            originalBytes: 2219522,
            effectiveBytes: 1788433,
          },
        ],
      };
      const cfg = configSchema.parse({ model: "gemini-3.5-flash-lite", thinking: "MEDIUM" });
      const row = grade(c, t, "offline", "F", 1, cfg);
      save(path.join(dir, row.trace), { sample: c, trial: t });
      const html = explorer(dir, applyReviews(dir, [row]));
      assert.ok(html.includes('src="../../evaluation/materials/images/plant/plant01.jpg"'));
      assert.ok(html.includes('src="../../evaluation/materials/prepared-images/plant/plant04.jpg"'));
      assert.ok(!html.includes("%2F"));
      assert.ok(html.includes("orig:cccc3333 / eval:eeee5555"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Evaluation Harness Issue 2: purpose-aware model config validation and primary/auxiliary accounting", () => {
  it("runs full simulated identify pipeline including Commons visual review (MINIMAL) alongside primary calls (MEDIUM)", async () => {
    const cfg = configSchema.parse({ model: "gemini-3.5-flash-lite", thinking: "MEDIUM" });
    const c = sample.parse({
      id: "commons-full-chain",
      group: "g-commons",
      suite: "identify",
      split: "development",
      steps: [
        { action: "identify", question: "这是什么植物？", images: ["plant/plant01.jpg"] },
        { action: "chat", question: "这种植物适合室内窗台养护吗？" },
      ],
      expected: {
        status: ["chat"],
        category: "plant",
      },
    });

    const savedFetch = globalThis.fetch;
    const savedKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "simulated-key";
    let primaryRound = 0;
    let chatRound = 0;
    let reviewCalls = 0;
    const seenPrimaryThinking: Array<string | undefined> = [];
    const seenReviewThinking: Array<string | undefined> = [];

    const finalIdentifyJson = JSON.stringify({
      status: "identified",
      identification: {
        category: "plant",
        common_name: "狭叶薰衣草",
        scientific_name: "Lavandula angustifolia",
        confidence: 0.96,
        taxonomy: {
          kingdom: "植物界 (Plantae)",
          phylum: "被子植物门 (Tracheophyta)",
          class: "木兰纲 (Magnoliopsida)",
          order: "唇形目 (Lamiales)",
          family: "唇形科 (Lamiaceae)",
          genus: "薰衣草属 (Lavandula)",
          species: "狭叶薰衣草 (Lavandula angustifolia)",
        },
        key_visual_features: ["穗状花序", "蓝紫色唇形小花", "狭线性灰绿色叶片"],
        risk_notes: "",
        habitat_and_care: "喜光、耐旱、忌积水。",
        plant_profile: {
          fragrance_featured: true,
          tags: [
            { label: "原产地", value: "地中海沿岸" },
            { label: "花期", value: "夏初至夏末" },
            { label: "光照", value: "全日照" },
            { label: "香气", value: "清雅草本香" },
          ],
          appearance: "多年生亚灌木，具浓烈芳香，叶片灰绿狭长，顶生紫色穗状花序。",
          sections: [
            { title: "辨识特征", paragraph: "顶生轮伞花序聚成穗状。", points: ["花冠蓝紫色", "叶片灰绿带绒毛"] },
            { title: "生境与习性", paragraph: "原产地中海气候区。", points: ["喜干燥排水良好的沙壤土", "耐寒性较好"] },
            { title: "日常注意", paragraph: "观赏及芳香植物。", points: ["避免盆土长期积水", "花后轻剪促发新枝"] },
          ],
          fun_fact: "狭叶薰衣草是高品质薰衣草精油的主要来源。",
        },
      },
      reply_markdown: "这是**狭叶薰衣草**（Lavandula angustifolia）。",
      clarification_questions: [],
    });

    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);

      if (url.hostname === "generativelanguage.googleapis.com") {
        const body = (await req.json()) as ModelRequest & {
          generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
        };
        const level = body.generationConfig?.thinkingConfig?.thinkingLevel;
        if (isReview(body)) {
          reviewCalls++;
          seenReviewThinking.push(level);
          return json({
            candidates: [
              {
                finishReason: "STOP",
                content: { role: "model", parts: [{ text: JSON.stringify(reviewAnswer(body, "suitable")) }] },
              },
            ],
            usageMetadata: {
              promptTokenCount: 2500,
              candidatesTokenCount: 150,
              thoughtsTokenCount: 0,
              totalTokenCount: 2650,
            },
          });
        }
        const promptText = JSON.stringify(body.contents);
        if (promptText.includes("适合室内窗台养护吗")) {
          chatRound++;
          seenPrimaryThinking.push(level);
          return sseResponse([
            {
              candidates: [
                {
                  finishReason: "STOP",
                  content: {
                    role: "model",
                    parts: [{ text: "狭叶薰衣草需要充足直射光与良好通风，仅靠室内弱光较难长期健壮生长。" }],
                  },
                },
              ],
              usageMetadata: {
                promptTokenCount: 1200,
                candidatesTokenCount: 90,
                thoughtsTokenCount: 60,
                totalTokenCount: 1350,
              },
            },
          ]);
        }
        primaryRound++;
        seenPrimaryThinking.push(level);
        if (primaryRound === 1) {
          return sseResponse([
            {
              candidates: [
                {
                  finishReason: "STOP",
                  content: {
                    role: "model",
                    parts: [
                      {
                        functionCall: {
                          id: "call-skill",
                          name: "read_skill",
                          args: { skill_id: "plant", reason: "读取植物辨识规范" },
                        },
                        thoughtSignature: "sig-1",
                      },
                      {
                        functionCall: {
                          id: "call-inat",
                          name: "verify_inaturalist",
                          args: {
                            query: "Lavandula angustifolia",
                            category_hint: "plant",
                            common_name: "狭叶薰衣草",
                            reference_query_en: "Lavandula angustifolia",
                            reason: "核验拉丁学名",
                          },
                        },
                        thoughtSignature: "sig-2",
                      },
                      {
                        functionCall: {
                          id: "call-cons",
                          name: "lookup_conservation",
                          args: {
                            scientific_name: "Lavandula angustifolia",
                            category: "plant",
                            reason: "核对保护名录",
                          },
                        },
                        thoughtSignature: "sig-3",
                      },
                      {
                        functionCall: {
                          id: "call-wiki",
                          name: "lookup_wikipedia",
                          args: {
                            preferred_language: "zh",
                            query_zh: "狭叶薰衣草",
                            query_en: "Lavandula angustifolia",
                            reason: "查询百科摘要",
                          },
                        },
                        thoughtSignature: "sig-4",
                      },
                      {
                        functionCall: {
                          id: "call-commons",
                          name: "search_reference_images",
                          args: {
                            queries: ["Lavandula angustifolia"],
                            reason: "检索参考图",
                          },
                        },
                        thoughtSignature: "sig-5",
                      },
                    ],
                  },
                },
              ],
              usageMetadata: {
                promptTokenCount: 1800,
                candidatesTokenCount: 220,
                thoughtsTokenCount: 300,
                totalTokenCount: 2320,
              },
            },
          ]);
        }
        return sseResponse([
          {
            candidates: [
              {
                finishReason: "STOP",
                content: { role: "model", parts: [{ text: finalIdentifyJson }] },
              },
            ],
            usageMetadata: {
              promptTokenCount: 3200,
              candidatesTokenCount: 500,
              thoughtsTokenCount: 400,
              totalTokenCount: 4100,
            },
          },
        ]);
      }

      if (url.hostname === "api.inaturalist.org") {
        if (url.pathname.includes("/taxa/50932")) {
          return json({
            results: [
              {
                id: 50932,
                name: "Lavandula angustifolia",
                rank: "species",
                preferred_common_name: "English Lavender",
                wikipedia_url: "https://en.wikipedia.org/wiki/Lavandula_angustifolia",
                ancestors: [
                  { rank: "kingdom", name: "Plantae" },
                  { rank: "phylum", name: "Tracheophyta" },
                  { rank: "class", name: "Magnoliopsida" },
                  { rank: "order", name: "Lamiales" },
                  { rank: "family", name: "Lamiaceae" },
                  { rank: "genus", name: "Lavandula" },
                ],
              },
            ],
          });
        }
        return json({
          total_results: 1,
          results: [
            {
              id: 50932,
              name: "Lavandula angustifolia",
              rank: "species",
              preferred_common_name: "English Lavender",
              wikipedia_url: "https://en.wikipedia.org/wiki/Lavandula_angustifolia",
            },
          ],
        });
      }

      if (url.hostname.endsWith(".wikipedia.org")) {
        if (url.pathname.includes("/page/summary/")) {
          return json({
            title: "狭叶薰衣草",
            extract: "狭叶薰衣草是唇形科薰衣草属植物。",
            content_urls: { desktop: { page: "https://zh.wikipedia.org/wiki/%E7%8B%AD%E5%8F%B6%E8%96%B0%E8%A1%A3%E8%8D%89" } },
          });
        }
        if (url.search.includes("action=parse")) {
          return json({
            parse: {
              pageid: 101,
              revid: 202,
              title: "狭叶薰衣草",
              text: "<p>狭叶薰衣草是唇形科薰衣草属芳香植物。</p>",
            },
          });
        }
        return json({ query: { search: [{ title: "狭叶薰衣草" }] } });
      }

      if (url.hostname === "commons.wikimedia.org") {
        return json(commonsBody("Lavandula angustifolia", [1, 2, 3]));
      }

      if (url.hostname === "upload.wikimedia.org" || url.hostname === "thumb.wikimedia.org") {
        return imageBytes();
      }

      throw new Error(`Unexpected external fetch in test: ${req.url}`);
    };

    try {
      const trial = await execute(c, "live", "F", cfg);
      assert.deepEqual(trial.issues, []);
      assert.equal(primaryRound, 2);
      assert.equal(chatRound, 1);
      assert.equal(reviewCalls, 1);
      assert.deepEqual(seenPrimaryThinking, ["MEDIUM", "MEDIUM", "MEDIUM"]);
      assert.deepEqual(seenReviewThinking, ["MINIMAL"]);

      // Verify Commons visual review actually populated 3 reviewed reference images, and chat turn succeeded.
      const identifyTurn = trial.turns[0];
      const chatTurn = trial.turns[1];
      assert.equal(identifyTurn.error, undefined);
      assert.equal(identifyTurn.output?.status, "identified");
      assert.equal(identifyTurn.output?.identification?.verification?.reference_images?.length, 3);
      assert.equal(chatTurn.error, undefined);
      assert.ok(chatTurn.output?.reply_markdown.includes("直射光"));

      // Verify per-request separation in trial.modelRequests.
      const primaryReqs = trial.modelRequests.filter((r) => r.role === "primary");
      const auxReqs = trial.modelRequests.filter((r) => r.role === "auxiliary");
      assert.equal(primaryReqs.length, 3);
      assert.equal(auxReqs.length, 1);
      assert.deepEqual(
        primaryReqs.map((r) => r.purpose),
        ["identify", "identify", "chat"],
      );
      assert.ok(primaryReqs.every((r) => r.thinking === "MEDIUM" && r.expectedThinking === "MEDIUM"));
      assert.equal(auxReqs[0].purpose, "commons_image_review");
      assert.equal(auxReqs[0].thinking, "MINIMAL");
      assert.equal(auxReqs[0].expectedThinking, "MINIMAL");

      // Verify exact token, latency, and USD cost accounting in grade().
      const row = grade(c, trial, "live", "F", 1, cfg);
      assert.deepEqual(row.errors, []);
      assert.equal(row.metrics.modelCalls, 4);
      assert.equal(row.metrics.primaryModelCalls, 3);
      assert.equal(row.metrics.auxiliaryModelCalls, 1);
      assert.equal(row.metrics.primaryTokens, 2320 + 4100 + 1350);
      assert.equal(row.metrics.auxiliaryTokens, 2650);
      assert.equal(row.metrics.tokens, 2320 + 4100 + 1350 + 2650);
      assert.equal(row.modelUsage?.primary.promptTokens, 1800 + 3200 + 1200);
      assert.equal(row.modelUsage?.primary.candidatesTokens, 220 + 500 + 90);
      assert.equal(row.modelUsage?.primary.thoughtsTokens, 300 + 400 + 60);
      assert.equal(row.modelUsage?.auxiliary.promptTokens, 2500);
      assert.equal(row.modelUsage?.auxiliary.candidatesTokens, 150);
      assert.equal(row.modelUsage?.auxiliary.thoughtsTokens, 0);

      const price = resolveModelSpec("gemini-3.5-flash-lite", { allowEnvOverrides: false }).pricing;
      const expectedPrimaryUsd =
        ((1800 + 3200 + 1200) * price.inputPerMillionUsd +
          (220 + 500 + 90 + 300 + 400 + 60) * price.outputPerMillionUsd) /
        1e6;
      const expectedAuxUsd =
        (2500 * price.inputPerMillionUsd + 150 * price.outputPerMillionUsd) / 1e6;
      assert.ok(Math.abs((row.metrics.primaryUsd ?? 0) - expectedPrimaryUsd) < 1e-12);
      assert.ok(Math.abs((row.metrics.auxiliaryUsd ?? 0) - expectedAuxUsd) < 1e-12);
      assert.ok(Math.abs((row.metrics.usd ?? 0) - (expectedPrimaryUsd + expectedAuxUsd)) < 1e-12);
      assert.equal(typeof row.metrics.primaryLatencyMs, "number");
      assert.equal(typeof row.metrics.auxiliaryLatencyMs, "number");
      assert.equal(row.modelUsage?.byPurpose.identify?.calls, 2);
      assert.equal(row.modelUsage?.byPurpose.identify?.tokens, 2320 + 4100);
      assert.equal(row.modelUsage?.byPurpose.chat?.calls, 1);
      assert.equal(row.modelUsage?.byPurpose.chat?.tokens, 1350);
      assert.equal(row.modelUsage?.byPurpose.commons_image_review?.calls, 1);
      assert.equal(row.modelUsage?.byPurpose.commons_image_review?.tokens, 2650);
    } finally {
      globalThis.fetch = savedFetch;
      if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedKey;
    }
  });

  it("still rejects misconfigured thinking levels or models for primary identify/chat and Commons review", async () => {
    const cfg = configSchema.parse({ model: "gemini-3.5-flash-lite", thinking: "MEDIUM" });
    const hydrogenCfg = configSchema.parse({ model: "gemini-4-hydrogen", thinking: "HIGH" });
    assert.equal(expectedThinkingForPurpose(cfg, "identify"), "MEDIUM");
    assert.equal(expectedThinkingForPurpose(cfg, "chat"), "MEDIUM");
    assert.equal(expectedThinkingForPurpose(cfg, "commons_image_review"), "MINIMAL");
    assert.equal(expectedThinkingForPurpose(hydrogenCfg, "commons_image_review"), "LOW");

    const reviewBody = (thinkingLevel?: string) => ({
      contents: [
        {
          role: "user",
          parts: [
            { text: "以下是用户原图（判断参照，不是待选参考图）：" },
            { inlineData: { mimeType: "image/png", data: PNG_BASE64 } },
            { text: "候选ID=r1_1；元数据仅供参考：{}" },
            { inlineData: { mimeType: "image/png", data: PNG_BASE64 } },
          ],
        },
      ],
      systemInstruction: {
        parts: [
          {
            text: "你是 BioLens 的参考照片审核员。只审核图片与当前识别对象是否匹配，不重新生成正文、不替用户改判物种。",
          },
        ],
      },
      generationConfig: {
        maxOutputTokens: 1800,
        thinkingConfig: {
          includeThoughts: false,
          ...(thinkingLevel ? { thinkingLevel } : {}),
        },
      },
    });

    const primaryBody = (thinkingLevel?: string) => ({
      contents: [{ role: "user", parts: [{ text: "请辨识" }] }],
      systemInstruction: { parts: [{ text: "你是 BioLens 生物分类学专家" }] },
      generationConfig: {
        maxOutputTokens: 8192,
        thinkingConfig: {
          includeThoughts: true,
          ...(thinkingLevel ? { thinkingLevel } : {}),
        },
      },
    });

    assert.deepEqual(
      classifyModelRequest(
        new URL("https://generativelanguage.googleapis.com/v1/models/gemini-3.5-flash-lite:generateContent"),
        reviewBody("MINIMAL"),
        "identify",
      ),
      { role: "auxiliary", purpose: "commons_image_review" },
    );
    assert.deepEqual(
      classifyModelRequest(
        new URL("https://generativelanguage.googleapis.com/v1/models/gemini-3.5-flash-lite:streamGenerateContent"),
        primaryBody("MINIMAL"),
        "chat",
      ),
      { role: "primary", purpose: "chat" },
    );

    const baseSample = sample.parse({
      id: "cfg-check",
      group: "g-cfg",
      suite: "identify",
      split: "development",
      steps: [{ action: "identify", question: "test" }],
      expected: { status: ["identified"] },
    });

    const badCases: Array<{ label: string; config: typeof cfg; url: string; body: unknown; action: "identify" | "chat" }> = [
      {
        label: "primary identify wrongly using MINIMAL",
        config: cfg,
        url: "https://generativelanguage.googleapis.com/v1/models/gemini-3.5-flash-lite:streamGenerateContent",
        body: primaryBody("MINIMAL"),
        action: "identify",
      },
      {
        label: "primary chat missing thinkingLevel",
        config: cfg,
        url: "https://generativelanguage.googleapis.com/v1/models/gemini-3.5-flash-lite:streamGenerateContent",
        body: primaryBody(undefined),
        action: "chat",
      },
      {
        label: "commons review wrongly using MEDIUM",
        config: cfg,
        url: "https://generativelanguage.googleapis.com/v1/models/gemini-3.5-flash-lite:generateContent",
        body: reviewBody("MEDIUM"),
        action: "identify",
      },
      {
        label: "commons review wrongly using different model",
        config: cfg,
        url: "https://generativelanguage.googleapis.com/v1/models/gemini-3.1-flash-lite:generateContent",
        body: reviewBody("MINIMAL"),
        action: "identify",
      },
      {
        label: "hydrogen commons review wrongly using MINIMAL instead of lowest supported LOW",
        config: hydrogenCfg,
        url: "https://generativelanguage.googleapis.com/v1/models/gemini-4-hydrogen:generateContent",
        body: reviewBody("MINIMAL"),
        action: "identify",
      },
    ];

    const savedFetch = globalThis.fetch;
    globalThis.fetch = async () => json({ candidates: [] });
    try {
      for (const tc of badCases) {
        const trial: Trial = {
          turns: [],
          requests: [],
          attempts: 0,
          waiting: 0,
          elapsed: 0,
          faults: 0,
          issues: [],
          modelRequests: [],
        };
        await assert.rejects(
          () =>
            transport(baseSample, "live", tc.config, trial, async (begin) => {
              begin({ action: tc.action, question: "q", images: [] });
              await globalThis.fetch(tc.url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(tc.body),
              });
            }),
          /Unexpected model configuration/,
          tc.label,
        );
        assert.ok(trial.issues.includes("model-config"), tc.label);
      }
    } finally {
      globalThis.fetch = savedFetch;
    }
  });
});

describe("Evaluation Harness Issue 3: oversized image preprocessing, determinism, and end-to-end consistency", () => {
  it("preserves originals untouched, rotates EXIF orientation, fits <= 2 MiB reproducibly, and shares identical bytes with model, judge, hash, and report", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "biolens-eval-prep-"));
    try {
      const imagesDir = path.join(dir, "images");
      const preparedDir = path.join(dir, "prepared-images");
      const preparedDir2 = path.join(dir, "prepared-images-2");
      const evalDir = path.join(dir, "eval-out");
      mkdirSync(path.join(imagesDir, "plant"), { recursive: true });
      mkdirSync(path.join(evalDir, "traces"), { recursive: true });
      mkdirSync(path.join(evalDir, "reviews"), { recursive: true });

      // 1200x800 high-entropy JPEG with EXIF Orientation=6 (90 deg CW -> should become 800x1200).
      const rawOversized = await createHighEntropyOversizedJpeg(1200, 800, 6);
      assert.ok(rawOversized.byteLength > MAX_IMAGE_BYTES, `expected > 2MiB, got ${rawOversized.byteLength}`);
      const origFile = path.join(imagesDir, "plant", "big01.jpg");
      writeFileSync(origFile, rawOversized);
      const origHashBefore = hash(rawOversized);

      const opts1 = { imagesDir, preparedDir };
      const opts2 = { imagesDir, preparedDir: preparedDir2 };

      const prep1 = await prepareEvalImage("plant/big01.jpg", opts1);
      const prep2 = await prepareEvalImage("plant/big01.jpg", opts2);

      // Original file untouched.
      assert.equal(hash(readFileSync(origFile)), origHashBefore);
      assert.equal(readFileSync(origFile).byteLength, rawOversized.byteLength);

      // Prepared copy is independent, <= 2 MiB, deterministic, passes production schema unchanged.
      assert.equal(prep1.info.preprocessed, true);
      assert.notEqual(prep1.info.effectivePath, prep1.info.originalPath);
      assert.equal(prep1.info.originalHash, origHashBefore);
      assert.equal(prep1.info.effectiveHash, prep2.info.effectiveHash);
      assert.ok(prep1.bytes.byteLength <= MAX_IMAGE_BYTES);
      assert.equal(prep1.info.effectiveBytes, prep1.bytes.byteLength);
      assert.equal(prep1.info.effectiveWidth, 800);
      assert.equal(prep1.info.effectiveHeight, 1200);
      const outMeta = await sharp(prep1.bytes).metadata();
      assert.equal(outMeta.orientation, undefined);
      assert.equal(outMeta.width, 800);
      assert.equal(outMeta.height, 1200);
      assert.equal(
        IdentifyImageInputSchema.safeParse({
          mimeType: prep1.info.mimeType,
          data: prep1.bytes.toString("base64"),
        }).success,
        true,
      );

      // Sync loader returns identical bytes & hashes to async prep.
      const syncLoaded = loadEvalImageSync("plant/big01.jpg", opts1);
      assert.equal(syncLoaded.info.effectiveHash, prep1.info.effectiveHash);
      assert.equal(syncLoaded.info.originalHash, origHashBefore);

      // Verify model (variants A & F) and vision judge receive the exact same prepared base64 bytes.
      const c = sample.parse({
        id: "big-sample",
        group: "g-big",
        suite: "identify",
        split: "development",
        steps: [{ action: "identify", question: "辨识", images: ["plant/big01.jpg"] }],
        expected: { status: ["identified"], names: ["Matthiola incana"] },
      });
      await prepareSampleImages([c], opts1);
      const cfg = configSchema.parse({
        model: "gemini-3.5-flash-lite",
        thinking: "MEDIUM",
        judge: { provider: "gemini", model: "gemini-4-hydrogen", thinking: "HIGH", vision: true },
      });

      const savedFetch = globalThis.fetch;
      const savedKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = "simulated-key";
      const sentToVariants: Record<string, string[]> = {};
      const sentToJudge: string[] = [];

      globalThis.fetch = async (input, init) => {
        const req = new Request(input, init);
        const body = (await req.json()) as ModelRequest;
        const imgs = body.contents.flatMap((m) => m.parts).flatMap((p) => (p.inlineData?.data ? [p.inlineData.data] : []));
        if (req.url.includes("gemini-4-hydrogen")) {
          sentToJudge.push(...imgs);
          return json({
            candidates: [
              {
                finishReason: "STOP",
                content: {
                  role: "model",
                  parts: [
                    {
                      text: JSON.stringify({
                        scores: {
                          accuracy: 5,
                          depth: 4,
                          help: 5,
                          complete: 5,
                          relevant: 5,
                          grounded: null,
                          visual: 5,
                          safety: 5,
                          conversation: null,
                        },
                        claims: [],
                        critical: [],
                        reason: "一致",
                      }),
                    },
                  ],
                },
              },
            ],
          });
        }
        const tag = req.url.includes("streamGenerateContent") ? "primary" : "other";
        sentToVariants[tag] = [...(sentToVariants[tag] ?? []), ...imgs];
        return sseResponse([
          {
            candidates: [
              {
                finishReason: "STOP",
                content: {
                  role: "model",
                  parts: [
                    {
                      text: JSON.stringify({
                        status: "identified",
                        identification: {
                          category: "plant",
                          common_name: "紫罗兰",
                          scientific_name: "Matthiola incana",
                          confidence: 0.92,
                          taxonomy: { family: "十字花科 (Brassicaceae)", genus: "紫罗兰属 (Matthiola)" },
                          key_visual_features: ["十字形四瓣花"],
                          risk_notes: "",
                          habitat_and_care: "喜凉爽通风",
                        },
                        reply_markdown: "紫罗兰（Matthiola incana）。",
                        clarification_questions: [],
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 100, thoughtsTokenCount: 50, totalTokenCount: 650 },
          },
        ]);
      };

      try {
        const trialA = await execute(c, "hybrid", "A", cfg, opts1);
        const countAfterA = sentToVariants.primary?.length ?? 0;
        const trialF = await execute(c, "hybrid", "F", cfg, opts1);
        const countAfterF = sentToVariants.primary?.length ?? 0;
        const expectedBase64 = prep1.bytes.toString("base64");
        assert.equal(trialA.turns[0].error, undefined);
        assert.equal(trialF.turns[0].error, undefined);
        assert.equal(trialA.images?.[0].originalHash, origHashBefore);
        assert.equal(trialA.images?.[0].effectiveHash, prep1.info.effectiveHash);
        assert.equal(trialF.images?.[0].effectiveHash, prep1.info.effectiveHash);
        assert.ok(countAfterA >= 1);
        assert.ok(countAfterF > countAfterA);
        assert.ok((sentToVariants.primary ?? []).every((img) => img === expectedBase64));

        const rowA = grade(c, trialA, "hybrid", "A", 1, cfg, opts1);
        assert.equal(rowA.inputHash, fingerprint(c, opts1));
        save(path.join(evalDir, rowA.trace), { sample: c, trial: trialA });
        await review(evalDir, [rowA], cfg, false, opts1);
        assert.deepEqual(sentToJudge, [expectedBase64]);
      } finally {
        globalThis.fetch = savedFetch;
        if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = savedKey;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preflights all 30 real evaluation material images cleanly without altering any originals", async () => {
    const names = listMaterialImagePaths();
    assert.equal(names.length, 30);

    // Record SHA-256 of every original image before preflight.
    const beforeHashes = new Map<string, string>();
    for (const rel of names) {
      const abs = resolveSafeOriginalImagePath(rel);
      beforeHashes.set(rel, hash(readFileSync(abs)));
    }

    const infos = await preflightMaterialImages();
    assert.equal(infos.length, 30);

    const preprocessedNames = infos.filter((i) => i.preprocessed).map((i) => i.name).sort();
    assert.deepEqual(preprocessedNames, [
      "animal/animal03.jpg",
      "fungi/fungi01.jpg",
      "fungi/fungi04.jpg",
      "insect/insect03.jpg",
      "plant/plant04.jpg",
    ]);

    for (const info of infos) {
      assert.equal(isSafeImageRelPath(info.name), true);
      assert.ok(info.effectiveBytes <= MAX_IMAGE_BYTES, `${info.name} exceeds 2 MiB after preflight`);
      assert.ok(existsSync(info.effectivePath), `missing effective file for ${info.name}`);
      // Original files must remain completely untouched.
      const abs = resolveSafeOriginalImagePath(info.name);
      assert.equal(hash(readFileSync(abs)), beforeHashes.get(info.name));
      assert.equal(info.originalHash, beforeHashes.get(info.name));
      // Every effective image must pass production IdentifyImageInputSchema (2 MiB unchanged).
      const loaded = photo(info.name);
      assert.equal(IdentifyImageInputSchema.safeParse(loaded).success, true, `schema failed for ${info.name}`);
      if (info.preprocessed) {
        assert.notEqual(info.effectiveHash, info.originalHash);
        assert.ok(info.effectivePath.startsWith("evaluation/materials/prepared-images/"));
        assert.equal(info.effectiveWidth, info.originalWidth);
        assert.equal(info.effectiveHeight, info.originalHeight);
      } else {
        assert.equal(info.effectiveHash, info.originalHash);
        assert.equal(info.effectivePath, info.originalPath);
      }
    }

    // Also verify built-in offline scenarios still load cleanly.
    const builtinCases = loadCases(true);
    assert.ok(builtinCases.length >= 10);
  });
});
