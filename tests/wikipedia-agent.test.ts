import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GenerateContentResponse, Part } from "@google/genai";
import { POST } from "../app/api/identify/route";
import { parseWikipediaToolDecision } from "../lib/genai";
import { clearINaturalistCache } from "../lib/inaturalist";
import { AgentIdentifyResponseSchema, IdentificationSchema } from "../lib/schema";
import { clearWikipediaCache } from "../lib/wikipedia";
import { clearCommonsCache } from "../lib/wikimedia-commons";
import { formatTaxonomySummary } from "../lib/taxonomy";
import { imageBytes, isReview, reviewAnswer } from "./helpers/commons-fixtures";

type Identification = ReturnType<typeof IdentificationSchema.parse>;
type ModelRequest = {
  serverTimeoutHeader?: string | null;
  contents: Array<{ parts: Part[] }>;
  systemInstruction?: { parts: Part[] };
  tools?: Array<{ functionDeclarations: Array<{ name: string }> }>;
  toolConfig?: { functionCallingConfig?: { mode: string } };
};

function specimen(common_name = "龟背竹", scientific_name = "Monstera deliciosa",
  category: Identification["category"] = "plant"): Identification {
  return IdentificationSchema.parse({ category, common_name, scientific_name, confidence: 0.94 });
}

function lookup(query: string, prefer = true, language: "zh" | "en" = "zh"): Part[] {
  const englishNames: Record<string, string> = {
    "法国斗牛犬": "French Bulldog", "家犬": "Dog", "布偶猫": "Ragdoll",
    "龟背竹": "Monstera deliciosa", "泰国星座龟背竹": "Monstera deliciosa 'Thai Constellation'",
    "东北虎": "Siberian tiger", "水曲柳": "Fraxinus mandshurica",
  };
  return [{ functionCall: {
    name: "lookup_wikipedia",
    args: {
      preferred_language: language, query_zh: query, query_en: englishNames[query] ?? query,
      reason: "当前查库结果未覆盖识别对象的具体类型。", prefer_wikipedia_reference: prefer,
    },
  } }];
}

const skip: Part[] = [{ text: JSON.stringify({ action: "skip", reason: "名称含义和分类层级一致，资料已经充分。" }) }];

function modelResponse(parts: Part[], finishReason = "STOP") {
  return { candidates: [{ finishReason, content: { role: "model", parts } }] } as GenerateContentResponse;
}

type Fixture = {
  id?: Identification;
  status?: "identified" | "needs_more_info" | "not_organism";
  rawAnswer?: string;
  decision?: Part[] | number;
  inat?: "missing" | "error";
  matchedName?: string;
  rank?: string;
  wikiError?: boolean;
  wikiMissing?: boolean;
  wikiNoImage?: boolean;
  wikiZhMissing?: boolean;
  wikiRateLimited?: boolean;
  inatDetailError?: boolean;
  inatAncestors?: Array<{ rank: string; name: string; preferred_common_name?: string }>;
  inatNoImage?: boolean;
  threatened?: boolean;
  commonsMissing?: boolean;
  commonsError?: boolean;
  globalIucn?: "EX" | "EW" | "CR" | "EN" | "VU" | "NT" | "LC";
};

/** Mock the real SDK transport and both external services; never make network requests. */
async function runPipeline(fixture: Fixture = {}) {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  const originalMock = process.env.MOCK_MODE;
  const events: string[] = [];
  const queries: string[] = [];
  const wikiQueries: string[] = [];
  const calls: ModelRequest[] = [];
  const unexpected: string[] = [];
  let taxonomyDetailCalls = 0;
  const reviewCalls: ModelRequest[] = [];
  const id = fixture.id ?? specimen();
  clearINaturalistCache();
  clearWikipediaCache();
  clearCommonsCache();
  process.env.GEMINI_API_KEY = "test-key-no-network";
  process.env.MOCK_MODE = "false";
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { "Content-Type": "application/json" },
    });
    if (url.hostname === "generativelanguage.googleapis.com") {
      const call = { ...await request.json() as ModelRequest, serverTimeoutHeader: request.headers.get("X-Server-Timeout") };
      if (isReview(call)) {
        reviewCalls.push(call); events.push("image_review");
        return json({ ...modelResponse([{ text: JSON.stringify(reviewAnswer(call)) }]), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 } });
      }
      calls.push(call);
      events.push(calls.length === 1 ? "identify" : "finalize");
      if (calls.length > 4) unexpected.push("extra model request");
      const report: Part[] = [{ text: fixture.rawAnswer ?? JSON.stringify({
          status: fixture.status ?? "identified",
          reply_markdown: "测试识别报告。",
          clarification_questions: [],
          identification: fixture.status === "not_organism" ? undefined : id,
        }) }];
      const callsNeeded = !fixture.rawAnswer && (!fixture.status || fixture.status === "identified") && id.confidence >= 0.75;
      const wikiCalls = typeof fixture.decision === "number" ? [] : (fixture.decision ?? []).filter(part => part.functionCall?.name === "lookup_wikipedia");
      const parts: Part[] = callsNeeded && calls.length === 1
        ? [{ functionCall: { name: "read_skill", args: { skill_id: id.category, reason: "读取本类群规范。" } } }]
        : callsNeeded && calls.length === 2 ? [
          ...(id.scientific_name ? [{ functionCall: { name: "verify_inaturalist", args: { query: id.scientific_name,
            common_name: id.common_name, reference_query_en: wikiCalls[0]?.functionCall?.args?.query_en ?? id.scientific_name,
            category_hint: id.category, reason: "核验当前学名。" } } }] : []),
          ...wikiCalls,
          ...(!id.scientific_name && !wikiCalls.length ? lookup(id.common_name) : []),
        ] : report;
      return json({
        ...modelResponse(parts),
        usageMetadata: { promptTokenCount: 100 * calls.length, candidatesTokenCount: 20, totalTokenCount: 100 * calls.length + 20 },
      });
    }
    if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa") {
      events.push("inaturalist");
      queries.push(url.searchParams.get("q") ?? "");
      if (fixture.inat === "error") throw new Error("Network timeout");
      return json({ results: fixture.inat === "missing" ? [] : [{
        id: 123,
        name: fixture.matchedName ?? id.scientific_name ?? id.common_name,
        rank: fixture.rank ?? "species",
        preferred_common_name: "基础分类名称",
        default_photo: fixture.inatNoImage ? undefined : {
          id: 456, medium_url: "https://example.com/base-taxon.jpg",
          attribution: "(c) Fixture photographer, some rights reserved (CC BY)", license_code: "cc-by",
        },
        wikipedia_url: "https://zh.wikipedia.org/wiki/BaseTaxon",
        conservation_status: { status: fixture.threatened ? "VU" : "LC" },
        conservation_statuses: fixture.globalIucn ? [{ status: fixture.globalIucn, authority: "IUCN Red List", place: null,
          taxon_name: id.scientific_name, url: "https://www.iucnredlist.org/species/1/2" }] : [],
        threatened: fixture.threatened,
      }] });
    }
    if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa/123") {
      taxonomyDetailCalls += 1;
      if (fixture.inatDetailError) return json({}, 503);
      return json({ results: [{
        id: 123, name: fixture.matchedName ?? (id.scientific_name || "Fixture species"),
        rank: fixture.rank ?? "species", preferred_common_name: "基础分类名称",
        ancestors: fixture.inatAncestors ?? [
          { rank: "kingdom", name: "Animalia", preferred_common_name: "动物界" },
          { rank: "phylum", name: "Chordata", preferred_common_name: "脊索动物门" },
          { rank: "class", name: "Mammalia", preferred_common_name: "哺乳纲" },
          { rank: "order", name: "Carnivora", preferred_common_name: "食肉目" },
          { rank: "family", name: "Fixtureidae", preferred_common_name: "数据库科" },
          { rank: "genus", name: "Fixtureus", preferred_common_name: "数据库属" },
        ],
      }] });
    }
    if (["zh.wikipedia.org", "en.wikipedia.org"].includes(url.hostname) && url.pathname.startsWith("/api/rest_v1/page/summary/")) {
      events.push("wikipedia");
      const query = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      wikiQueries.push(query);
      if (fixture.wikiError) throw new Error("Network timeout");
      if (fixture.wikiRateLimited) return new Response("rate limited", { status: 429, headers: { "Retry-After": "30" } });
      if (fixture.wikiMissing || (fixture.wikiZhMissing && url.hostname === "zh.wikipedia.org")) return json({}, 404);
      return json({
        title: query,
        extract: "仅供对照的词条资料。",
        thumbnail: fixture.wikiNoImage ? undefined : { source: "https://example.com/specific-reference.jpg" },
        content_urls: { desktop: { page: `https://${url.hostname}/wiki/${encodeURIComponent(query)}` } },
      });
    }
    if (["zh.wikipedia.org", "en.wikipedia.org"].includes(url.hostname) && url.pathname === "/w/api.php" && url.searchParams.get("action") === "parse") return json({}, 404);
    if (["zh.wikipedia.org", "en.wikipedia.org"].includes(url.hostname) && url.pathname === "/w/api.php" &&
      (fixture.wikiMissing || (fixture.wikiZhMissing && url.hostname === "zh.wikipedia.org"))) {
      return json(["query", [], [], []]);
    }
    if (url.hostname === "commons.wikimedia.org" && url.pathname === "/w/api.php") {
      events.push("commons");
      if (fixture.commonsError) return json({}, 503);
      return json({ batchcomplete: true, query: { pages: fixture.commonsMissing ? [] : [1, 2, 3].map((n) => ({
        title: `File:${id.scientific_name || id.common_name} ${n}.jpg`, index: n,
        imageinfo: [{ url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/Commons_reference_${n}.jpg`,
          descriptionurl: `https://commons.wikimedia.org/wiki/File:Commons_reference_${n}.jpg`,
          mime: "image/jpeg", width: 1200, height: 900,
          extmetadata: { Artist: { value: "Fixture author" }, LicenseShortName: { value: "CC BY-SA 4.0" } } }],
      })) } });
    }
    if (["upload.wikimedia.org", "thumb.wikimedia.org"].includes(url.hostname)) return imageBytes();
    unexpected.push(url.origin + url.pathname);
    return json({}, 400);
  };
  try {
    const response = await POST(new Request("http://localhost/api/identify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        images: [{ mimeType: "image/jpeg", data: Buffer.from("photo-fixture").toString("base64") }],
        previousAnalysis: { category: id.category },
      }),
    }));
    assert.equal(response.status, 200);
    const result = AgentIdentifyResponseSchema.parse(await response.json());
    assert.deepEqual(unexpected, []);
    const decisionCall = calls.find((call) => call.tools?.[0].functionDeclarations.length === 1);
    return { result, events, calls, decisionCall, queries, wikiQueries, taxonomyDetailCalls, reviewCalls };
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
}

describe("animal conservation pipeline", () => {
  it("inserts a three-value tag even when iNaturalist fails, preserving body and confidence", async () => {
    const { result } = await runPipeline({ id: specimen("麻雀", "Passer montanus", "animal"), inat: "error" });
    const id = result.identification!;
    assert.equal(id.animal_tags?.length, 4);
    assert.deepEqual(id.animal_tags?.find((tag) => tag.label === "保护级别"), { label: "保护级别", value: "三有动物" });
    assert.equal(id.confidence, 0.94);
    assert.ok(result.reply_markdown.includes("## 辨识要点"));
    assert.ok(id.risk_notes?.includes("三有动物"));
  });
  it("uses national or IUCN as one slot when both match and retains both sources", async () => {
    const { result } = await runPipeline({ id: specimen("大熊猫", "Ailuropoda melanoleuca", "animal"), globalIucn: "VU" });
    const id = result.identification!;
    const assessment = id.verification.animal_conservation!;
    assert.equal(assessment.protection?.level, "国家一级");
    assert.equal(assessment.iucn?.level, "易危");
    assert.equal(id.animal_tags?.length, 4);
    assert.equal(id.animal_tags?.filter((tag) => ["保护级别", "濒危等级"].includes(tag.label)).length, 1);
    assert.deepEqual(id.animal_tags?.find((tag) => ["保护级别", "濒危等级"].includes(tag.label)), assessment.selected_tag);
  });
  it("uses only a sourced endangered tag for an unlisted species without labelling it nationally protected", async () => {
    const { result } = await runPipeline({ id: specimen("狮", "Panthera leo", "animal"), globalIucn: "VU", threatened: true });
    const id = result.identification!;
    assert.equal(id.verification.animal_conservation?.protection, undefined);
    assert.deepEqual(id.animal_tags?.find((tag) => tag.label === "濒危等级"), { label: "濒危等级", value: "易危" });
    assert.ok(!id.risk_notes?.includes("政府公开名录"));
  });
  it("does not add protection or endangered tags for domestic dogs or LC unlisted species", async () => {
    for (const name of ["Canis lupus familiaris", "Felis catus"]) {
      const { result } = await runPipeline({ id: specimen("家养动物", name, "animal"), globalIucn: "LC" });
      assert.equal(result.identification?.animal_tags?.length, 4);
      assert.equal(result.identification?.verification.animal_conservation?.selected_tag, undefined);
    }
  });
});

describe("insect conservation pipeline", () => {
  it("checks national and global status, preserves one Chinese tag and re-normalizes the insect article after lookup", async () => {
    const { result } = await runPipeline({ id: specimen("金斑喙凤蝶", "Teinopalpus aureus", "insect"), globalIucn: "EN" });
    const id = result.identification!;
    const assessment = id.verification.insect_conservation!;
    assert.equal(assessment.protection?.level, "国家一级");
    assert.equal(assessment.iucn?.level, "濒危");
    assert.equal(id.insect_tags?.length, 4);
    const tags = id.insect_tags!.filter((tag) => ["保护级别", "濒危等级"].includes(tag.label));
    assert.deepEqual(tags, [assessment.selected_tag]);
    assert.equal(id.insect_profile?.sections.length, 3);
    assert.equal(id.insect_profile?.sections[0].title, "辨识要点");
    assert.ok(id.insect_profile?.sections[2].points.some((point) => point.includes("国家一级")));
    assert.ok(result.reply_markdown.includes(`${tags[0].label}：${tags[0].value}`));
    assert.equal(id.verification.animal_conservation, undefined);
    assert.equal(id.animal_tags, undefined);
    assert.equal(id.confidence, 0.94);
    assert.ok(result.pipeline_trace.some((step) => step.step === "insect_conservation"));
  });
  it("checks three-value arthropods independently of iNaturalist availability", async () => {
    const { result } = await runPipeline({ id: specimen("施氏塞勒蛛", "Cyriopagopus schmidti", "insect"), inat: "error" });
    const id = result.identification!;
    assert.equal(id.verification.insect_conservation?.protection?.level, "三有动物");
    assert.ok(id.insect_tags?.some((tag) => tag.label === "保护级别" && tag.value === "三有动物"));
    assert.equal(id.insect_profile?.health_risk_section, undefined);
    assert.equal(id.insect_tags?.length, 4);
  });
});

describe("fungi conservation pipeline", () => {
  it("checks national and global status, inserts one verified Chinese tag, and preserves fungi safety in section 3", async () => {
    const { result } = await runPipeline({
      id: specimen("松口蘑", "Tricholoma matsutake", "fungi"),
      globalIucn: "VU",
    });
    const id = result.identification!;
    const assessment = id.verification.fungi_conservation!;
    assert.equal(assessment.protection?.level, "国家二级");
    assert.equal(assessment.iucn?.level, "易危");
    assert.equal(id.fungi_tags?.length, 4);
    const conservationTags = id.fungi_tags!.filter((tag) => ["保护级别", "濒危等级"].includes(tag.label));
    assert.deepEqual(conservationTags, [assessment.selected_tag]);
    assert.equal(id.fungi_profile?.sections.length, 3);
    assert.equal(id.fungi_profile?.sections[0].title, "辨识要点");
    assert.ok(id.fungi_profile?.sections[2].points.some((point) => point.includes("无法作为可食用依据")));
    assert.ok(id.fungi_profile?.sections[2].points.some((point) => point.includes("国家二级")));
    assert.ok(result.reply_markdown.includes(`${conservationTags[0].label}：${conservationTags[0].value}`));
    assert.equal(id.verification.plant_conservation, undefined);
    assert.ok(result.pipeline_trace.some((step) => step.step === "fungi_conservation"));
  });

  it("keeps verified national protection for fungi even when iNaturalist is unavailable", async () => {
    const { result } = await runPipeline({
      id: specimen("冬虫夏草", "Ophiocordyceps sinensis", "fungi"),
      inat: "error",
    });
    const id = result.identification!;
    assert.equal(id.verification.fungi_conservation?.protection?.level, "国家二级");
    assert.ok(id.fungi_tags?.some((tag) => tag.label === "保护级别" && tag.value === "国家二级"));
    assert.equal(id.fungi_tags?.length, 4);
  });
});

describe("Wikipedia native tool decision validation", () => {
  it("accepts a native lookup and an explicit skip, including fenced skip JSON", () => {
    assert.equal(parseWikipediaToolDecision(modelResponse(lookup("法国斗牛犬")))?.action, "lookup_wikipedia");
    assert.equal(parseWikipediaToolDecision(modelResponse(skip))?.action, "skip");
    assert.equal(parseWikipediaToolDecision(modelResponse([{ text: '```json\n{"action":"skip","reason":"同一物种的别名。"}\n```' }]))?.action, "skip");
  });

  it("rejects invalid tools, multiple calls, bad arguments, and text pretending to call a tool", () => {
    const invalid: Part[][] = [
      [{ functionCall: { name: "arbitrary_tool", args: {} } }],
      [...lookup("法国斗牛犬"), ...lookup("布偶猫")],
      lookup(""), lookup("https://example.com"), lookup("first\nsecond"), lookup("a".repeat(121)),
      [{ functionCall: { name: "lookup_wikipedia", args: { query: "家犬", reason: "test", prefer_wikipedia_reference: "true" } } }],
      [{ functionCall: { name: "lookup_wikipedia", args: { preferred_language: "de", query_zh: "家犬", query_en: "Dog", reason: "test", prefer_wikipedia_reference: true } } }],
      [{ functionCall: { name: "lookup_wikipedia", args: { preferred_language: "en", query_zh: "家犬", reason: "test", prefer_wikipedia_reference: true } } }],
      [{ text: '{"action":"lookup_wikipedia","query":"家犬","reason":"test"}' }],
      [{ text: "我已经查过 Wikipedia 了。" }],
    ];
    for (const parts of invalid) assert.equal(parseWikipediaToolDecision(modelResponse(parts)), null);
    assert.equal(parseWikipediaToolDecision(modelResponse(lookup("家犬"), "MAX_TOKENS")), null);
  });

  it("does not accept a tool call attached to a safety-blocked response", () => {
    assert.throws(() => parseWikipediaToolDecision(modelResponse(lookup("家犬"), "SAFETY")), /安全策略/);
  });
});

describe("in-loop reference evidence and Commons-only reconciliation", () => {
  it("replaces model family/genus and all seven ranks with the iNaturalist detail lineage", async () => {
    const id = specimen();
    id.taxonomy = { family: "模型给出的科", genus: "模型给出的属" };
    const { result, calls, taxonomyDetailCalls } = await runPipeline({ id });
    assert.equal(taxonomyDetailCalls, 1);
    assert.equal(result.identification?.taxonomy.source, "inaturalist");
    assert.equal(result.identification?.taxonomy.family, "数据库科 (Fixtureidae)");
    assert.equal(result.identification?.taxonomy.genus, "数据库属 (Fixtureus)");
    assert.equal(result.identification?.taxonomy.kingdom, "动物界 (Animalia)");
    assert.equal(result.identification?.taxonomy.species, "基础分类名称 (Monstera deliciosa)");
    assert.ok(JSON.stringify(calls[2].contents).includes("数据库科 (Fixtureidae)"));
  });

  it("keeps model family/genus clearly sourced when the iNaturalist lineage request fails", async () => {
    const id = specimen();
    id.taxonomy = { family: "模型科", genus: "模型属" };
    const { result } = await runPipeline({ id, inatDetailError: true });
    assert.equal(result.identification?.taxonomy.family, "模型科");
    assert.equal(result.identification?.taxonomy.genus, "模型属");
    assert.equal(result.identification?.taxonomy.source, "model");
    assert.equal(result.identification?.taxonomy.kingdom, undefined);
    assert.ok(result.pipeline_trace.some(step => step.step === "inaturalist_verify" && step.detail.includes("分类保留模型结果")));
  });

  it("falls back to the lowest two valid model ranks (skipping gaps, excluding species) when iNaturalist has no match", async () => {
    const id = specimen("未知稀有虫", "Rareus fictus", "insect");
    id.taxonomy = {
      kingdom: "动物界 (Animalia)",
      phylum: "节肢动物门 (Arthropoda)",
      class: "昆虫纲 (Insecta)",
      order: "",
      family: "未提供",
      genus: "虚构属 (Rareus)",
      species: "虚构种 (Rareus fictus)",
    };
    const { result } = await runPipeline({ id, inat: "missing" });
    assert.equal(result.identification?.taxonomy.source, "model");
    assert.equal(
      formatTaxonomySummary(result.identification?.taxonomy),
      "昆虫纲 (Insecta) / 虚构属 (Rareus)",
    );
  });

  it("uses iNaturalist lowest two ranks without mixing model family/genus guesses on order-level matches", async () => {
    const id = specimen("螳螂", "Mantodea", "insect");
    id.taxonomy = {
      kingdom: "动物界 (Animalia)",
      class: "昆虫纲 (Insecta)",
      order: "螳螂目 (Mantodea)",
      family: "模型猜测科",
      genus: "模型猜测属",
    };
    const { result } = await runPipeline({
      id,
      matchedName: "Mantodea",
      rank: "order",
      inatAncestors: [
        { rank: "kingdom", name: "Animalia", preferred_common_name: "动物界" },
        { rank: "phylum", name: "Arthropoda", preferred_common_name: "节肢动物门" },
        { rank: "class", name: "Insecta", preferred_common_name: "昆虫纲" },
      ],
    });
    assert.equal(result.identification?.taxonomy.source, "inaturalist");
    assert.equal(
      formatTaxonomySummary(result.identification?.taxonomy),
      "昆虫纲 (Insecta) / 基础分类名称 (Mantodea)",
    );
  });

  it("collects Wiki and iNat references before prose, without a post-prose decision call", async () => {
    const { result, events, calls, reviewCalls, queries, wikiQueries, decisionCall } = await runPipeline({
      id: specimen("法国斗牛犬", "Canis lupus familiaris", "animal"), matchedName: "Canis familiaris", decision: lookup("法国斗牛犬"),
    });
    assert.deepEqual(queries, ["Canis lupus familiaris"]);
    assert.deepEqual(wikiQueries, ["法国斗牛犬"]);
    assert.equal(calls.length, 3); assert.equal(reviewCalls.length, 1); assert.equal(decisionCall, undefined);
    const prompt = JSON.stringify(calls[2].contents);
    assert.ok(prompt.includes("Canis familiaris") && prompt.includes("仅供对照的词条资料"));
    assert.ok(events.indexOf("wikipedia") < events.lastIndexOf("finalize"));
    assert.ok(events.indexOf("commons") < events.lastIndexOf("finalize"));
    assert.equal(result.identification?.verification.reference_source, "wikimedia_commons");
    assert.equal(result.cumulative_usage?.total_tokens, 780);
    assert.ok(!result.trace_spans?.some(span => span.name === "llm.wikipedia_decide"));
  });

  for (const id of [specimen("布偶猫", "Felis catus", "animal"), specimen("泰国星座龟背竹", "Monstera deliciosa", "plant"), specimen("东北虎", "Panthera tigris altaica", "animal")]) {
    it(`keeps precise article queries and Commons-only photos for ${id.common_name}`, async () => {
      const { result, wikiQueries } = await runPipeline({ id, decision: lookup(id.common_name) });
      assert.equal(wikiQueries[0], id.common_name);
      assert.deepEqual(result.identification?.verification.reference_images?.map(image => image.source), Array(3).fill("wikimedia_commons"));
    });
  }

  it("still queries Wiki references when old skip decisions or equivalent names are supplied", async () => {
    const { result, wikiQueries } = await runPipeline({ decision: skip });
    assert.deepEqual(wikiQueries, ["龟背竹"]);
    assert.equal(result.identification?.verification.reference_source, "wikimedia_commons");
    assert.equal(result.identification?.verification.reference_images?.[0].license, "CC BY-SA 4.0");
  });

  it("uses the explicit English article title without a sidecar LLM", async () => {
    const { result, wikiQueries } = await runPipeline({ id: specimen("法国斗牛犬", "Canis familiaris", "animal"), decision: lookup("法国斗牛犬", true, "en") });
    assert.deepEqual(wikiQueries, ["French Bulldog"]);
    assert.ok(result.identification?.verification.wikipedia_url?.startsWith("https://en.wikipedia.org/wiki/"));
    assert.equal(result.identification?.verification.reference_source, "wikimedia_commons");
  });

  it("switches to the English backup only when the Chinese article is absent", async () => {
    const { result, wikiQueries } = await runPipeline({ id: specimen("法国斗牛犬", "Canis familiaris", "animal"), decision: lookup("法国斗牛犬"), wikiZhMissing: true });
    assert.deepEqual(wikiQueries, ["法国斗牛犬", "French Bulldog"]);
    assert.equal(result.identification?.verification.reference_source, "wikimedia_commons");
  });

  it("records rate limiting without changing language or retrying after drafting", async () => {
    const { result, wikiQueries, calls } = await runPipeline({ decision: lookup("龟背竹"), wikiRateLimited: true });
    assert.deepEqual(wikiQueries, ["龟背竹"]); assert.equal(calls.length, 3);
    const detail = result.pipeline_trace.find(step => step.step === "wikipedia_enrich")?.detail;
    assert.ok(detail?.includes("HTTP 429") && detail.includes("30 秒后重试") && detail.includes("未切换语言重试"));
    assert.equal(result.identification?.verification.reference_source, "wikimedia_commons");
  });

  it("keeps the Commons branch independent of unavailable upstream photos", async () => {
    for (const fixture of [{ inat: "missing" }, { inat: "error" }, { inatNoImage: true }, { wikiNoImage: true }] satisfies Fixture[]) {
      const { result, calls } = await runPipeline(fixture);
      assert.equal(calls.length, 3); assert.equal(result.identification?.verification.reference_images?.length, 3);
      assert.equal(result.identification?.verification.reference_source, "wikimedia_commons");
    }
  });

  it("never infers a scientific name from an English article title when no Latin candidate exists", async () => {
    const { result, queries } = await runPipeline({ id: specimen("家犬", "", "animal") });
    assert.deepEqual(queries, []); assert.equal(result.identification?.verification.source, "unverified");
    assert.equal(result.identification?.verification.reference_source, "wikimedia_commons");
  });

  it("retains protection warnings with three Commons photos", async () => {
    const { result } = await runPipeline({ id: specimen("水曲柳", "Fraxinus mandschurica", "plant"), decision: lookup("水曲柳", false), threatened: true });
    assert.deepEqual(result.identification?.verification.reference_images?.map(image => image.source), Array(3).fill("wikimedia_commons"));
    assert.ok(result.identification?.risk_notes?.includes("国家重点保护野生植物名录"));
  });

  it("puts one sourced Chinese conservation tag in the four-tag report when both checks match", async () => {
    const { result } = await runPipeline({ id: specimen("银杏", "Ginkgo biloba", "plant"), globalIucn: "EN" });
    const assessment = result.identification!.verification.plant_conservation!;
    assert.equal(assessment.protection?.level, "国家一级");
    assert.equal(assessment.iucn?.level, "濒危");
    const tags = result.identification!.plant_profile!.tags;
    assert.equal(tags.length, 4);
    const conservationTags = tags.filter((tag) => ["保护级别", "濒危等级"].includes(tag.label));
    assert.equal(conservationTags.length, 1);
    assert.deepEqual(conservationTags[0], assessment.selected_tag);
    assert.ok(result.reply_markdown.includes(`${assessment.selected_tag!.label}：${assessment.selected_tag!.value}`));
  });

  it("does not equate a regional or unsourced threat summary with national protection", async () => {
    const { result } = await runPipeline({ threatened: true });
    assert.equal(result.identification!.verification.plant_conservation?.selected_tag, undefined);
    assert.ok(!result.identification!.risk_notes?.includes("国家重点保护野生植物名录"));
  });
  it("keeps a verified national-only label and protection note when iNaturalist is unavailable", async () => {
    const { result } = await runPipeline({ id: specimen("水曲柳", "Fraxinus mandschurica", "plant"), inat: "error" });
    const tags = result.identification!.plant_profile!.tags;
    assert.ok(tags.some((tag) => tag.label === "保护级别" && tag.value === "国家二级"));
    assert.equal(result.identification!.verification.source, "unverified");
    assert.ok(result.identification!.risk_notes?.includes("国家重点保护野生植物名录（国家二级）"));
  });

  it("still appends national protection notes when model risk_notes incidentally mentions 保护", async () => {
    const plantWithIncidentalWord = {
      ...specimen("银杏", "Ginkgo biloba", "plant"),
      risk_notes: "观赏时请注意保护周边生态环境，勿折枝。",
    };
    const plantRun = await runPipeline({ id: plantWithIncidentalWord });
    assert.ok(plantRun.result.identification?.risk_notes?.includes("国家重点保护野生植物名录（国家一级）"));

    const fungiWithIncidentalWord = {
      ...specimen("松口蘑", "Tricholoma matsutake", "fungi"),
      risk_notes: "野外观察应注意保护森林腐殖层。",
    };
    const fungiRun = await runPipeline({ id: fungiWithIncidentalWord });
    assert.ok(fungiRun.result.identification?.risk_notes?.includes("国家重点保护名录（国家二级）"));
  });

  it("strips plant_profile and keeps preliminary summary when /api/identify receives a low-confidence plant", async () => {
    const lowConfPlant = {
      ...specimen("龟背竹", "Monstera deliciosa", "plant"),
      confidence: 0.6,
      risk_notes: "汁液对宠物有刺激性，避免啃咬。",
    };
    const { result } = await runPipeline({ id: lowConfPlant });
    assert.equal(result.status, "needs_more_info");
    assert.equal(result.identification?.plant_profile, undefined);
    assert.ok(result.reply_markdown.includes("汁液对宠物有刺激性"));
    assert.ok(!result.reply_markdown.includes("### 小趣闻"));
  });

  it("ignores obsolete invalid sidecar decisions and completes without an extra model request", async () => {
    for (const decision of [[{ text: "无效决策" }], 400] satisfies Array<Part[] | number>) {
      const { result, calls, decisionCall } = await runPipeline({ decision });
      assert.equal(calls.length, 3); assert.equal(decisionCall, undefined);
      assert.equal(result.status, "identified");
    }
  });

  it("uses three Commons photos on Wikipedia failure, no match, or missing image", async () => {
    for (const fallback of [{ wikiError: true }, { wikiMissing: true }, { wikiNoImage: true }]) {
      const { result } = await runPipeline({ decision: lookup("泰国星座龟背竹"), ...fallback });
      assert.equal(result.status, "identified");
      assert.equal(result.identification?.verification.source, "inaturalist");
      assert.equal(result.identification?.verification.reference_source, "wikimedia_commons");
      assert.ok(result.identification?.verification.reference_title?.includes("1.jpg"));
      assert.equal(result.identification?.verification.reference_image_url, "https://upload.wikimedia.org/wikipedia/commons/a/ab/Commons_reference_1.jpg");
      assert.equal(result.identification?.verification.reference_images?.length, 3);
    }
  });

  it("skips lookup and tool decisions for non-organisms, clarification, and degraded output", async () => {
    for (const fixture of [
      { status: "not_organism" }, { status: "needs_more_info" }, { rawAnswer: "结构化输出解析失败。" },
    ] satisfies Fixture[]) {
      const { result, events } = await runPipeline(fixture);
      assert.deepEqual(events, ["identify"]);
      assert.equal(result.pipeline_trace.find((step) => step.step === "inaturalist_verify")?.status, "skipped");
      assert.equal(result.pipeline_trace.find((step) => step.step === "wikipedia_decide")?.status, "skipped");
    }
  });

  it("retains the model result without inventing a reference when neither database has a match", async () => {
    const { result } = await runPipeline({ inat: "missing", wikiMissing: true, commonsMissing: true, decision: lookup("龟背竹") });
    assert.equal(result.status, "identified");
    assert.equal(result.identification?.confidence, 0.94);
    assert.equal(result.identification?.verification.source, "unverified");
    assert.equal(result.identification?.verification.reference_image_url, undefined);
    assert.deepEqual(result.identification?.verification.reference_images, []);
  });
});
