import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Content, Part } from "@google/genai";
import { z } from "zod";
import { POST } from "../app/api/identify/route";
import { clearINaturalistCache } from "../lib/inaturalist";
import { AgentIdentifyResponseSchema } from "../lib/schema";
import { clearWikipediaCache } from "../lib/wikipedia";
import { clearCommonsCache } from "../lib/wikimedia-commons";
import { runAgentLoop } from "../lib/harness/runner";
import { TOOL_PROFILES } from "../lib/harness/policy";
import { createBatchTrackingState, createDefaultToolRegistry, ToolRegistry } from "../lib/harness/tool-registry";
import { createEmptyEvidenceBag, type ToolContext, type ToolDefinition } from "../lib/harness/types";
import { lookupConservationTool, verifyINaturalistTool } from "../lib/harness/tools";
import type { AgentStreamEvent } from "../lib/harness/events";
import { createInitialLiveStreamState, reduceLiveStreamState } from "../lib/harness/events";
import { listSkillMetadata } from "../lib/skills";

type ModelRequest = { contents: Content[]; tools?: Array<{ functionDeclarations: unknown[] }>; toolConfig?: { functionCallingConfig?: { mode: string } } };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const call = (name: string, args: Record<string, unknown>): Part => ({ functionCall: { name, args } });
const skill = (id = "animal") => call("read_skill", { skill_id: id, reason: "先读本类群规范。" });
const inat = (name = "Ailuropoda melanoleuca") => call("verify_inaturalist", { query: name, reason: "核验候选学名。" });
const conservation = (name = "Ailuropoda melanoleuca", category = "animal") => call("lookup_conservation", { scientific_name: name, category, reason: "核对保护资料。" });
const wiki = () => call("lookup_wikipedia", { query_zh: "法国斗牛犬", query_en: "French Bulldog", preferred_language: "zh", reason: "查询具体犬种。" });
const draft = (scientific_name = "Ailuropoda melanoleuca", category = "animal", text = "待复核的报告。", status = "identified", confidence = 0.95, common_name = "同名候选"): Part[] => [{ text: JSON.stringify({
  status, reply_markdown: text, clarification_questions: [], identification: { scientific_name, category, common_name, confidence },
}) }];
const initialContents: Content[] = [{ role: "user", parts: [{ text: "识别这张照片。" }] }];

function taxon(name: string) {
  return { id: 47144, name, rank: "species", preferred_common_name: "同名候选",
    wikipedia_url: "https://zh.wikipedia.org/wiki/Example", default_photo: { medium_url: "https://example.com/taxon.jpg" },
    ancestors: [{ rank: "kingdom", name: "Animalia" }], conservation_status: { status: "VU" },
    conservation_statuses: [{ status: "VU", authority: "IUCN Red List", place: null, taxon_name: name, url: "https://www.iucnredlist.org/species/1/2" }],
  };
}

async function withTransport<T>(replies: Part[][], run: (requests: ModelRequest[], queries: string[]) => Promise<T>, options: {
  failure?: "missing" | "error";
  matchedName?: string;
  rank?: string;
  taxonId?: number;
  onInat?: () => void;
} = {}) {
  const saved = { fetch: globalThis.fetch, key: process.env.GEMINI_API_KEY, mock: process.env.MOCK_MODE };
  process.env.GEMINI_API_KEY = "test-key-finalization";
  process.env.MOCK_MODE = "false";
  clearINaturalistCache(); clearWikipediaCache(); clearCommonsCache();
  const requests: ModelRequest[] = [];
  const queries: string[] = [];
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === "generativelanguage.googleapis.com") {
      requests.push(await req.json() as ModelRequest);
      const parts = replies[requests.length - 1];
      assert.ok(parts, "Unexpected extra model call");
      if (url.pathname.includes("streamGenerateContent")) {
        const chunks = parts.flatMap(part => part.text && !part.thought ? (part.text.match(/[\s\S]{1,32}/g) ?? []).map(text => ({ text })) : [part]);
        return new Response(chunks.map((part, i) => `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [part] },
          ...(i === chunks.length - 1 ? { finishReason: "STOP" } : {}) }],
          ...(i === chunks.length - 1 ? { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 } } : {}),
        })}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
      }
      return json({ candidates: [{ finishReason: "STOP", content: { role: "model", parts } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 } });
    }
    if (url.hostname === "api.inaturalist.org" && url.pathname === "/v1/taxa") {
      const query = url.searchParams.get("q")!;
      queries.push(query);
      options.onInat?.();
      if (options.failure === "error") throw new Error("Network unavailable");
      return json({ results: options.failure === "missing" ? [] : [{ ...taxon(options.matchedName ?? (query === "Canis lupus familiaris" ? "Canis familiaris" : query)),
        ...(options.rank ? { rank: options.rank } : {}), ...(options.taxonId ? { id: options.taxonId } : {}) }] });
    }
    if (url.hostname === "zh.wikipedia.org") return json({ title: "法国斗牛犬", extract: "WIKI_BREED_EVIDENCE：直立蝙蝠耳的伴侣犬。",
      thumbnail: { source: "https://example.com/breed.jpg" }, content_urls: { desktop: { page: "https://zh.wikipedia.org/wiki/French_Bulldog" } } });
    if (url.hostname === "commons.wikimedia.org") return json({ query: { pages: [] } });
    throw new Error(`Unexpected external request: ${url.origin}${url.pathname}`);
  };
  try { return await run(requests, queries); }
  finally {
    globalThis.fetch = saved.fetch;
    if (saved.key === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved.key;
    if (saved.mock === undefined) delete process.env.MOCK_MODE; else process.env.MOCK_MODE = saved.mock;
    clearINaturalistCache(); clearWikipediaCache(); clearCommonsCache();
  }
}

describe("identify pre-finalization evidence loop", () => {
  for (const [id, separateSkill, useWiki] of [["e004c7cf", true, true], ["bd5aee5b", false, false], ["fd9432a6", false, true]] as const) {
    it(`replays ${id}'s verified hybrid spelling change without a second report or protection tool call`, async () => {
      const query = "Lycoris albiflora", canonical = "Lycoris × albiflora";
      const checks = [inat(query), conservation(query, "plant"), ...(useWiki ? [call("lookup_wikipedia", {
        query_zh: "乳白石蒜", query_en: query, preferred_language: "zh", reason: "核对杂交背景。",
      })] : [])];
      await withTransport([...(separateSkill ? [[skill("plant")]] : []), [...(separateSkill ? [] : [skill("plant")]), ...checks],
        draft(canonical, "plant", "唯一一份正文。", "identified", 0.96, "乳白石蒜")], async (requests, queries) => {
        const events: AgentStreamEvent[] = [];
        const result = await runAgentLoop({ profile: "identify", initialContents, streamModel: true, onEvent: event => events.push(event) });
        assert.equal(requests.length, separateSkill ? 3 : 2);
        assert.deepEqual(queries, [query]);
        assert.equal(result.toolCalls.filter(call => call.tool === "lookup_conservation").length, 1);
        assert.equal(result.evidence.conservation[0].scientificName, canonical);
        assert.equal(result.evidence.conservation[0].inatTaxonId, 196743);
        assert.ok(!result.traceSpans.some(span => span.name === "guardrail.identify_finalization"));
        assert.deepEqual([...new Set(events.filter(event => event.type === "answer_delta").map(event => event.round))], [requests.length]);
        assert.equal(result.evidence.inaturalist[0].result.verified && result.evidence.inaturalist[0].result.taxonomy?.hybrid, `同名候选 (${canonical})`);
      }, { matchedName: canonical, rank: "hybrid", taxonId: 196743 });
    });
  }

  it("lets the model explicitly reuse a real lookup for a synonym and carries its decision into reconciliation", async () => {
    const original = "Testus originalis", synonym = "Testus synonymus";
    const answer: Part[] = [{ text: JSON.stringify({ status: "identified", reply_markdown: "根据已有资料采用同义名称。", clarification_questions: [],
      identification: { category: "animal", common_name: "同名候选", scientific_name: synonym, confidence: 0.95,
        evidence_reuse: { query: original, taxon_id: 47144, reason: "测试资料表明两名称是同一对象的新旧名称，照片候选没有改变。" } },
    }) }];
    await withTransport([[skill(), inat(original), conservation(original)], answer], async (requests, queries) => {
      const res = await POST(new Request("http://localhost/api/identify", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ images: [{ mimeType: "image/jpeg", data: Buffer.from("fixture-photo").toString("base64") }] }) }));
      assert.equal(res.status, 200);
      const result = AgentIdentifyResponseSchema.parse(await res.json());
      assert.equal(requests.length, 2, "no extra report or reconciliation decision call");
      assert.deepEqual(queries, [original]);
      assert.equal(result.identification?.scientific_name, synonym);
      assert.equal(result.identification?.verification.taxon_id, 47144);
      assert.ok(result.trace_spans?.some(span => span.name === "guardrail.identity_reuse"));
      assert.ok(!result.trace_spans?.some(span => span.name === "guardrail.identify_finalization" || span.name === "tool.inaturalist_reconcile"));
      assert.ok(result.identification?.verification.animal_conservation?.iucn);
    }, { matchedName: synonym });
  });

  it("returns the hybrid classification in the final API payload without triggering reconciliation backfill", async () => {
    const query = "Lycoris albiflora", canonical = "Lycoris × albiflora";
    await withTransport([[skill("plant"), inat(query), conservation(query, "plant")],
      draft(canonical, "plant", "杂交种报告。", "identified", 0.96, "同名候选")], async (requests, queries) => {
      const res = await POST(new Request("http://localhost/api/identify", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ images: [{ mimeType: "image/jpeg", data: Buffer.from("hybrid-fixture").toString("base64") }] }) }));
      assert.equal(res.status, 200);
      const result = AgentIdentifyResponseSchema.parse(await res.json());
      assert.equal(requests.length, 2);
      assert.deepEqual(queries, [query]);
      assert.equal(result.identification?.taxonomy.hybrid, `同名候选 (${canonical})`);
      assert.equal(result.identification?.taxonomy.species, undefined);
      assert.equal(result.identification?.taxonomy.source, "inaturalist");
      assert.ok(!result.trace_spans?.some(span => ["guardrail.identify_finalization", "tool.inaturalist_reconcile", "tool.plant_conservation"].includes(span.name)));
    }, { matchedName: canonical, rank: "hybrid", taxonId: 196743 });
  });

  for (const explicit of [false, true]) {
    it(`runs the ${explicit ? "native" : "automatic"} national precheck while iNaturalist is pending, and gives the model only the merged evidence`, async () => {
      const sci = "Ginkgo biloba";
      const nativeParts = [skill("plant"), inat(sci), ...(explicit ? [conservation(sci, "plant")] : [])];
      nativeParts.forEach(part => { part.functionCall!.id = `native-${part.functionCall!.name}`; });
      await withTransport([nativeParts, draft(sci, "plant", "合并证据后的最终正文。")], async requests => {
        let finishPrecheck!: () => void;
        const prechecked = new Promise<void>(resolve => { finishPrecheck = resolve; });
        const order: string[] = [];
        let preparations = 0;
        const registry = createDefaultToolRegistry().register({ ...verifyINaturalistTool, timeoutMs: 1000,
          execute: async (args, ctx) => {
            order.push("inat-start");
            await prechecked;
            assert.equal(requests.length, 1, "no report is generated while either evidence phase is pending");
            ctx.evidence.inaturalist.push({ query: args.query, coordsUsed: false, durationMs: 1, result: {
              verified: true, cached: false, matched_name: sci, taxon_id: 1,
              iucn_global: { category: "EN", taxon_name: sci, source_url: "https://www.iucnredlist.org/species/1/2" },
            } });
            order.push("inat-end");
            return { ok: true, status: "ok", traceStep: "inaturalist_verify", detail: "分类返回", response: { output: { verified: true } } };
          },
        }).register({ ...lookupConservationTool,
          prepare: (args, ctx) => {
            preparations++;
            assert.deepEqual(order, ["inat-start"], "prechecking must not wait for classification to return");
            assert.equal(ctx.evidence.conservation.length, 0, "a preliminary lookup is not final evidence");
            const initial = lookupConservationTool.prepare!(args, ctx);
            order.push("national-precheck"); finishPrecheck();
            return initial;
          },
          execute: async (args, ctx, signal, initial) => {
            assert.equal(ctx.initiator ?? "model", explicit ? "model" : "verification");
            assert.deepEqual(order, ["inat-start", "national-precheck", "inat-end"]);
            assert.ok(initial, "the local result is reused rather than looked up again");
            order.push("merge");
            return lookupConservationTool.execute(args, ctx, signal, initial);
          },
        });
        const events: AgentStreamEvent[] = [];
        const result = await runAgentLoop({ profile: "identify", initialContents, registry, streamModel: true, onEvent: event => events.push(event) });
        assert.equal(requests.length, 2);
        assert.equal(preparations, 1);
        assert.equal(result.evidence.conservation.length, 1);
        assert.equal(result.evidence.conservation[0].usedVerifiedInat, true);
        assert.equal(result.evidence.conservation[0].plant?.protection?.level, "国家一级");
        assert.equal(result.evidence.conservation[0].plant?.iucn?.level, "濒危");
        const parts = requests[1].contents.at(-1)!.parts!;
        assert.deepEqual(parts.flatMap(part => part.functionResponse ? [part.functionResponse.id] : []), nativeParts.map(part => part.functionCall!.id));
        const returned = explicit ? parts.find(part => part.functionResponse?.name === "lookup_conservation")!.functionResponse!.response!.output
          : JSON.parse(parts.find(part => part.text?.includes("系统已在本轮"))!.text!.split("\n")[1]).find((part: { name: string }) => part.name === "lookup_conservation").response.output;
        assert.equal((returned as { inaturalist_iucn_checked: boolean }).inaturalist_iucn_checked, true);
        assert.ok(!result.traceSpans.some(span => span.name === "guardrail.identify_finalization"));
        assert.deepEqual([...new Set(events.filter(event => event.type === "answer_delta").map(event => event.round))], [2]);
        const preparation = result.traceSpans.find(span => span.name === "tool.lookup_conservation.prepare")!;
        const verification = result.traceSpans.find(span => span.name === "tool.verify_inaturalist")!;
        assert.ok(preparation);
        assert.ok(preparation.start_offset_ms <= verification.start_offset_ms + verification.duration_ms);
        assert.equal(preparation.attributes?.phase, "local_precheck");
      });
    });
  }

  it("completes protection before the report when verification preceded Skill loading", async () => {
    await withTransport([[inat()], [skill()], draft()], async requests => {
      const result = await runAgentLoop({ profile: "identify", initialContents });
      assert.equal(requests.length, 3);
      assert.ok(requests[2].contents.at(-1)?.parts?.some(part => part.text?.includes("国家一级")));
      assert.ok(!result.traceSpans.some(span => span.name === "guardrail.identify_finalization"));
    });
  });

  it("merges protection with an equivalent author-suffixed Latin query before generating any prose", async () => {
    await withTransport([[skill(), inat("Ailuropoda melanoleuca David, 1869"), conservation()], draft()], async requests => {
      const result = await runAgentLoop({ profile: "identify", initialContents });
      assert.equal(requests.length, 2);
      assert.equal(result.evidence.conservation.at(-1)?.usedVerifiedInat, true);
      assert.ok(!result.traceSpans.some(span => span.name === "guardrail.identify_finalization"));
    }, { matchedName: "Ailuropoda melanoleuca" });
  });

  for (const failure of ["error", "timeout", "quota"] as const) {
    it(`does not rewrite the report just to repeat a native protection ${failure}`, async () => {
      await withTransport([[skill(), inat(), conservation()], draft()], async requests => {
        const registry = createDefaultToolRegistry().register({ ...lookupConservationTool, timeoutMs: 20, execute: async () => {
          if (failure === "timeout") return new Promise(() => {});
          throw new Error("Protection adapter failed");
        } });
        const profile = failure === "quota" ? { ...TOOL_PROFILES.identify,
          perToolMaxCalls: { ...TOOL_PROFILES.identify.perToolMaxCalls, lookup_conservation: 0 } } : "identify";
        const result = await runAgentLoop({ profile, initialContents, registry });
        assert.equal(requests.length, 2);
        assert.equal(result.evidence.conservation.length, 0, "failure must not become a successful assessment");
        assert.equal(result.evidence.conservationFailures?.length, 1);
        assert.ok(!result.traceSpans.some(span => span.name === "guardrail.identify_finalization"));
      });
    });
  }

  it("streams only the accepted report when an early draft still needs evidence", async () => {
    await withTransport([[skill()], draft("Ailuropoda melanoleuca", "animal", "未核验草稿"),
      draft("Ailuropoda melanoleuca", "animal", "已核验定稿")], async requests => {
      const events: AgentStreamEvent[] = [];
      await runAgentLoop({ profile: "identify", initialContents, streamModel: true, onEvent: event => events.push(event) });
      const deltas = events.filter(event => event.type === "answer_delta");
      assert.equal(requests.length, 3);
      assert.ok(deltas.length > 1, "the accepted report still emits multiple streamed chunks");
      assert.deepEqual([...new Set(deltas.map(event => event.round))], [3]);
      assert.ok(!deltas.map(event => event.delta).join("").includes("未核验草稿"));
      assert.ok(deltas.map(event => event.delta).join("").includes("已核验定稿"));
    });
  });

  it("does not stream a draft and regenerate just to assess protection for the Lavandula genus", async () => {
    await withTransport([[skill("plant")], [inat("Lavandula")], draft("Lavandula", "plant", "属级报告。", "identified", 0.95, "薰衣草属")], async requests => {
      const events: Array<{ type: string; round?: number }> = [];
      const result = await runAgentLoop({ profile: "identify", initialContents, onEvent: event => events.push(event) });
      assert.equal(requests.length, 3, "one Skill turn, one verification turn, and exactly one report turn");
      const data = requests[2].contents.at(-1)?.parts?.find(part => part.text?.includes("系统已在本轮"))?.text;
      assert.ok(data?.includes("学名未明确到可核对的物种"));
      assert.ok(data?.includes('"national_protection":null'));
      assert.equal(result.evidence.conservation[0].scientificName, "Lavandula");
      assert.ok(!result.traceSpans.some(span => span.name === "guardrail.identify_finalization"));
      assert.equal(result.traceSpans.filter(span => span.kind === "llm" && typeof (span.output as { answer_chars?: unknown } | undefined)?.answer_chars === "number").length, 1);
      assert.ok(!events.some(event => event.type === "self_repair"));
    }, { rank: "genus" });
  });
  it("completes the real French Bulldog trace's omitted protection check before the first report, without a rewrite turn", async () => {
    await withTransport([[skill(), inat("Canis lupus familiaris"), wiki()],
      draft("Canis lupus familiaris", "animal", "已整合两库及保护核对的报告。", "identified", 0.95, "法国斗牛犬")], async (requests, queries) => {
      const res = await POST(new Request("http://localhost/api/identify", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ images: [{ mimeType: "image/jpeg", data: Buffer.from("fixture-photo").toString("base64") }] }) }));
      assert.equal(res.status, 200);
      const result = AgentIdentifyResponseSchema.parse(await res.json());
      assert.equal(requests.length, 2, "only tool selection and one report-generation turn are needed");
      assert.deepEqual(queries, ["Canis lupus familiaris"]);
      const parts = requests[1].contents.at(-1)?.parts || [];
      assert.equal(parts.filter(part => part.functionResponse).length, 3, "preserve exactly the model's three native tool responses");
      const supplementalText = parts.find(part => part.text?.includes("系统已在本轮"))?.text;
      assert.ok(supplementalText);
      const supplementalResults = JSON.parse(supplementalText.split("\n")[1]) as Array<{ name: string; response: { output: { inaturalist_iucn_checked: boolean } } }>;
      assert.equal(supplementalResults.find(tool => tool.name === "lookup_conservation")?.response.output.inaturalist_iucn_checked, true);
      assert.ok(result.trace_spans?.some(span => span.name === "tool.lookup_conservation" && span.attributes?.initiator === "verification"));
      assert.ok(!result.trace_spans?.some(span => span.name === "guardrail.identify_finalization"));
      assert.ok(result.pipeline_trace.some(step => step.step === "conservation_companion"));
    });
  });

  it("returns national protection before drafting even if the paired iNaturalist query failed", async () => {
    await withTransport([[skill(), inat()], draft()], async (requests, queries) => {
      const result = await runAgentLoop({ profile: "identify", initialContents });
      assert.equal(requests.length, 2);
      assert.equal(queries.length, 1);
      assert.ok(requests[1].contents.at(-1)?.parts?.some(part => part.text?.includes("国家一级")));
      assert.equal(result.evidence.conservation[0].usedVerifiedInat, false);
      assert.ok(!result.traceSpans.some(span => span.name === "guardrail.identify_finalization"));
    }, { failure: "error" });
  });

  it("rejects a Chinese-name tool call without sending it, then lets the model correct it to a Latin scientific name", async () => {
    await withTransport([[skill(), inat("大熊猫")], [inat()], draft()], async (requests, queries) => {
      const result = await runAgentLoop({ profile: "identify", initialContents });
      assert.equal(requests.length, 3);
      assert.deepEqual(queries, ["Ailuropoda melanoleuca"]);
      assert.ok(JSON.stringify(requests[1].contents.at(-1)).includes("iNaturalist 仅接受拉丁学名"));
      assert.ok(result.toolCalls.some(call => call.tool === "verify_inaturalist" && call.errorCode === "INVALID_TOOL_ARGS"));
      assert.ok(!result.traceSpans.some(span => span.name === "guardrail.identify_finalization"));
    });
  });

  it("repairs the Skill + Wikipedia -> premature report path before publishing, and reuses the checks in reconciliation", async () => {
    const report = (text: string): Part[] => [{ text: JSON.stringify({ status: "identified", reply_markdown: text,
      clarification_questions: [], identification: { category: "animal", common_name: "法国斗牛犬", scientific_name: "Canis lupus familiaris", confidence: 0.95,
        animal_profile: { sections: [{ title: "辨识要点", paragraph: "", points: [text] },
          { title: "犬种资料", paragraph: "", points: ["品种资料。"] }, { title: "观察记录", paragraph: "", points: ["观察记录。"] }], fun_fact: "趣闻资料。" },
      } }) }];
    await withTransport([[skill(), wiki()], report("草稿"), report("已结合分类核验的报告。")], async (requests, queries) => {
      const res = await POST(new Request("http://localhost/api/identify", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ images: [{ mimeType: "image/jpeg", data: Buffer.from("fixture-photo").toString("base64") }] }) }));
      assert.equal(res.status, 200);
      const result = AgentIdentifyResponseSchema.parse(await res.json());
      assert.equal(requests.length, 3);
      assert.deepEqual(queries, ["Canis lupus familiaris"]);
      const finalContext = JSON.stringify(requests[2].contents);
      assert.ok(finalContext.includes("Canis familiaris"));
      assert.ok(finalContext.includes("WIKI_BREED_EVIDENCE"));
      assert.ok(finalContext.includes("动物辨识与图鉴编写规范"));
      assert.ok(requests[2].contents.at(-1)?.parts?.every(part => !part.functionResponse), "runtime checks are data, not unmatched native function responses");
      assert.ok(result.trace_spans?.some(span => span.name === "guardrail.identify_finalization"));
      assert.ok(result.trace_spans?.some(span => span.name === "tool.verify_inaturalist" && span.attributes?.initiator === "finalization"));
      assert.ok(result.pipeline_trace.some(step => step.step === "evidence_finalize"));
      assert.equal(result.identification?.verification.taxon_id, 47144);
      assert.ok(result.reply_markdown.includes("已结合分类核验的报告。"));
      assert.ok(!result.reply_markdown.includes("草稿"));
    });
  });

  it("completes a missing Skill and independent candidate checks in one batch for a premature draft", async () => {
    await withTransport([draft(), draft(), draft("Ailuropoda melanoleuca", "animal", "定稿。")], async (requests, queries) => {
      const result = await runAgentLoop({ profile: "identify", initialContents });
      assert.equal(requests.length, 2);
      assert.deepEqual(queries, ["Ailuropoda melanoleuca"]);
      assert.ok(JSON.stringify(requests[1].contents.at(-1)).includes("skill_id"));
      assert.ok(requests[1].contents.at(-1)?.parts?.some(part => part.text?.includes('"verified":true')));
      assert.deepEqual(result.activeSkills.map(s => s.id), ["animal"]);
    });
  });

  it("keeps the normal parallel-tool path at two model turns with no redundant finalization queries", async () => {
    await withTransport([[skill(), inat(), conservation()], draft()], async (requests, queries) => {
      const result = await runAgentLoop({ profile: "identify", initialContents });
      assert.equal(requests.length, 2);
      assert.equal(queries.length, 1);
      const cons = requests[1].contents.at(-1)?.parts?.find(part => part.functionResponse?.name === "lookup_conservation")?.functionResponse?.response?.output as { iucn_global: { level: string } };
      assert.equal(cons.iucn_global.level, "易危");
      assert.ok(!result.traceSpans.some(span => span.name === "guardrail.identify_finalization"));
      assert.ok(!result.traceSpans.some(span => span.name === "guardrail.conservation_companion"));
      assert.equal(result.evidence.conservation.length, 1);
    });
  });

  it("rechecks a changed scientific candidate even if the model retains the same common name", async () => {
    await withTransport([[skill("plant"), inat("Acer palmatum"), conservation("Acer palmatum", "plant")],
      draft("Ginkgo biloba", "plant"), draft("Ginkgo biloba", "plant")], async (requests, queries) => {
      await runAgentLoop({ profile: "identify", initialContents });
      assert.deepEqual(queries, ["Acer palmatum", "Ginkgo biloba"]);
      const supplemental = JSON.stringify(requests[2].contents.at(-1));
      assert.ok(supplemental.includes("Ginkgo biloba"));
      assert.ok(!supplemental.includes("Acer palmatum"));
    });
  });

  for (const failure of ["missing", "error"] as const) {
    it(`feeds a ${failure} lookup back before conservative finalization without retrying it`, async () => {
      await withTransport([[skill()], draft(), draft("Ailuropoda melanoleuca", "animal", "数据库未核验，保留照片候选。")], async (requests, queries) => {
        const result = await runAgentLoop({ profile: "identify", initialContents });
        assert.equal(queries.length, 1);
        assert.equal(requests.length, 3);
        assert.ok(requests[2].contents.at(-1)?.parts?.[0].text?.includes('"verified":false'));
        assert.equal(result.evidence.inaturalist[0].result.verified, false);
      }, { failure });
    });
  }

  it("respects the existing token budget instead of opening a new repair round", async () => {
    await withTransport([[skill()], draft()], async (requests, queries) => {
      const result = await runAgentLoop({ profile: "identify", initialContents, maxTotalTokens: 100 });
      assert.deepEqual(requests.map(req => req.toolConfig?.functionCallingConfig?.mode), ["AUTO", "NONE"]);
      assert.equal(queries.length, 0);
      assert.ok(result.pipelineTrace.some(step => step.step === "evidence_finalize" && step.status === "degraded"));
    });
  });

  it("keeps finalization inside the existing round limit", async () => {
    await withTransport([draft(), draft()], async (requests, queries) => {
      const result = await runAgentLoop({ profile: { ...TOOL_PROFILES.identify, maxRounds: 1 }, initialContents });
      assert.equal(requests.length, 2);
      assert.equal(queries.length, 1);
      assert.equal(requests[1].toolConfig?.functionCallingConfig?.mode, "NONE");
      assert.ok(result.traceSpans.some(span => span.name === "guardrail.round_budget"));
      assert.ok(!result.pipelineTrace.some(step => step.step === "evidence_finalize" && step.status === "degraded"));
    });
  });

  it("does not retry a finalization check refused by the existing tool quota", async () => {
    await withTransport([[skill()], draft(), draft()], async (requests, queries) => {
      const result = await runAgentLoop({ profile: { ...TOOL_PROFILES.identify,
        perToolMaxCalls: { ...TOOL_PROFILES.identify.perToolMaxCalls, verify_inaturalist: 0 } }, initialContents });
      assert.equal(requests.length, 3);
      assert.equal(queries.length, 0);
      assert.ok(result.toolCalls.some(call => call.errorCode === "TOOL_LIMIT_REACHED"));
      assert.ok(result.pipelineTrace.some(step => step.step === "evidence_finalize" && step.status === "degraded"));
    });
  });

  it("clears the streamed draft as soon as finalization repair begins", () => {
    const draftState = reduceLiveStreamState(createInitialLiveStreamState(), { type: "answer_delta", trace_id: "tr", span_id: "draft", round: 2, delta: "未核验草稿" });
    const pending = reduceLiveStreamState(draftState, { type: "self_repair", trace_id: "tr", span_id: "check", stage: "identify_finalization",
      reason: "补证", status: "ok", duration_ms: 0, detail: "正在补证" });
    assert.equal(pending.answerPreview, "");
    const final = reduceLiveStreamState(pending, { type: "answer_delta", trace_id: "tr", span_id: "final", round: 3, delta: "已核验定稿" });
    assert.equal(final.answerPreview, "已核验定稿");
  });

  it("does not add identification checks to chat, non-organisms, tentative or low-confidence answers", async () => {
    for (const [profile, answer] of [
      ["chat", draft()], ["identify", draft("", "other", "非生物。", "not_organism")],
      ["identify", draft("Amanita", "fungi", "请补拍。", "needs_more_info", 0.5)],
      ["identify", draft("Amanita", "fungi", "置信度不足。", "identified", 0.6)],
    ] as const) {
      await withTransport([answer], async (requests, queries) => {
        await runAgentLoop({ profile, initialContents });
        assert.equal(requests.length, 1); assert.equal(queries.length, 0);
      });
    }
  });

  it("honors cancellation during finalization lookup without requesting a final report afterwards", async () => {
    const controller = new AbortController();
    await withTransport([[skill()], draft()], async (requests) => {
      await assert.rejects(runAgentLoop({ profile: "identify", initialContents, signal: controller.signal }), /取消|abort/i);
      assert.equal(requests.length, 2);
    }, { onInat: () => controller.abort() });
  });
});

function context(): ToolContext {
  return { profile: "identify", catalog: listSkillMetadata(), loadedSkills: new Map(), evidence: createEmptyEvidenceBag(), maxSkills: 4, fetchImpl: globalThis.fetch };
}

describe("dependency-aware concurrent tool batches", () => {
  it("isolates local precheck failures without losing the independent classification result", async () => {
    const ctx = context();
    let merges = 0;
    const registry = createDefaultToolRegistry().register({ ...lookupConservationTool,
      prepare: () => { throw new Error("Local snapshot failed"); },
      execute: async () => { merges++; throw new Error("Must not merge a failed precheck"); },
    }).register({ ...verifyINaturalistTool, execute: async (args, ctx) => {
      ctx.evidence.inaturalist.push({ query: args.query, coordsUsed: false, durationMs: 1,
        result: { verified: true, cached: false, matched_name: args.query, taxon_id: 1 } });
      return { ok: true, status: "ok", traceStep: "inaturalist_verify", detail: "分类成功", response: { output: { verified: true } } };
    } });
    const result = await registry.executeBatch([conservation().functionCall!, inat().functionCall!], TOOL_PROFILES.identify, ctx, createBatchTrackingState(), 1);
    assert.equal(result.records[0].errorCode, "TOOL_EXECUTION_ERROR");
    assert.equal(result.records[1].status, "ok");
    assert.equal(ctx.evidence.inaturalist[0].result.verified, true);
    assert.equal(ctx.evidence.conservation.length, 0);
    assert.equal(ctx.evidence.conservationFailures?.length, 1);
    assert.equal(merges, 0);
  });

  it("does not publish a final protection result when cancelled after local prechecking", async () => {
    const controller = new AbortController();
    const ctx = context(); ctx.signal = controller.signal;
    let preparations = 0, merges = 0;
    const registry = createDefaultToolRegistry().register({ ...lookupConservationTool,
      prepare: (args, ctx) => {
        preparations++;
        const initial = lookupConservationTool.prepare!(args, ctx);
        queueMicrotask(() => controller.abort());
        return initial;
      },
      execute: async (args, ctx, signal, initial) => { merges++; return lookupConservationTool.execute(args, ctx, signal, initial); },
    }).register({ ...verifyINaturalistTool, execute: () => new Promise(() => {}) });
    await assert.rejects(registry.executeBatch([conservation().functionCall!, inat().functionCall!], TOOL_PROFILES.identify, ctx, createBatchTrackingState(), 1), /取消|abort/i);
    assert.equal(preparations, 1);
    assert.equal(merges, 0);
    assert.equal(ctx.evidence.conservation.length, 0);
  });

  it("shares one local precheck and merged result across duplicate native protection IDs", async () => {
    const ctx = context();
    let preparations = 0;
    const registry = createDefaultToolRegistry().register({ ...lookupConservationTool, prepare: (args, ctx) => {
      preparations++; return lookupConservationTool.prepare!(args, ctx);
    } });
    const tracking = createBatchTrackingState();
    const request = conservation().functionCall!;
    const result = await registry.executeBatch([{ ...request, id: "first" }, { ...request, id: "second" }],
      { ...TOOL_PROFILES.identify, perToolMaxCalls: { ...TOOL_PROFILES.identify.perToolMaxCalls, lookup_conservation: 1 } }, ctx, tracking, 1);
    assert.equal(preparations, 1);
    assert.equal(tracking.toolCallCounts.get("lookup_conservation"), 1);
    assert.deepEqual(result.toolParts.map(part => part.functionResponse?.id), ["first", "second"]);
    assert.equal(ctx.evidence.conservation.length, 1);
    assert.deepEqual(result.toolParts[0].functionResponse?.response, result.toolParts[1].functionResponse?.response);
  });

  it("waits for an equivalent author-suffixed scientific query before merging its global assessment", async () => {
    const ctx = context();
    const queriedName = "Ginkgo biloba L.";
    const registry = createDefaultToolRegistry().register({ ...verifyINaturalistTool, execute: async () => {
      // Force an async boundary: a dependency-free protection call would finish too early.
      await new Promise(resolve => setImmediate(resolve));
      ctx.evidence.inaturalist.push({ query: queriedName, coordsUsed: false, durationMs: 1, result: {
        verified: true, cached: false, matched_name: "Ginkgo biloba", taxon_id: 1,
        iucn_global: { category: "EN", taxon_name: "Ginkgo biloba", source_url: "https://www.iucnredlist.org/species/1/2" },
      } });
      return { ok: true, status: "ok", traceStep: "inaturalist_verify", detail: "已核验", response: { output: { verified: true } } };
    } });
    const batch = await registry.executeBatch([conservation("Ginkgo biloba", "plant").functionCall!, inat(queriedName).functionCall!], TOOL_PROFILES.identify, ctx, createBatchTrackingState(), 1);
    const assessment = batch.toolParts[0].functionResponse?.response?.output as { inaturalist_iucn_checked: boolean; iucn_global: { level: string } };
    assert.equal(assessment.inaturalist_iucn_checked, true);
    assert.equal(assessment.iucn_global.level, "濒危");
  });

  it("waits only for the matching iNaturalist result while Wikipedia runs concurrently, regardless of call order", async () => {
    const ctx = context();
    let release!: () => void;
    const wikiStarted = new Promise<void>(resolve => { release = resolve; });
    let inatFinished = false;
    const registry = createDefaultToolRegistry().register({ ...verifyINaturalistTool, execute: async (args, ctx) => {
      await wikiStarted;
      ctx.evidence.inaturalist.push({ query: args.query, coordsUsed: false, durationMs: 0, result: {
        verified: true, cached: false, matched_name: args.query, taxon_id: 1,
        iucn_global: { category: "VU", taxon_name: args.query, source_url: "https://www.iucnredlist.org/species/1/2" },
      } });
      inatFinished = true;
      return { ok: true, status: "ok", traceStep: "inaturalist_verify", detail: "已核验", response: { output: { verified: true } } };
    } });
    ctx.fetchImpl = async () => { assert.equal(inatFinished, false); release(); return json({ title: "法国斗牛犬", extract: "品种资料" }); };
    const batch = await registry.executeBatch([conservation().functionCall!, inat().functionCall!, wiki().functionCall!], TOOL_PROFILES.identify, ctx, createBatchTrackingState(), 1);
    const result = batch.toolParts[0].functionResponse?.response?.output as { national_protection: { level: string }; iucn_global: { level: string } };
    assert.equal(result.national_protection.level, "国家一级");
    assert.equal(result.iucn_global.level, "易危");
    assert.ok(inatFinished);
  });

  it("coalesces identical simultaneous calls into one quota slot and preserves both native response IDs", async () => {
    let executions = 0;
    const tool: ToolDefinition = { name: "lookup_wikipedia", permission: "external_network", timeoutMs: 100,
      schema: z.object({ query: z.string() }), buildDeclaration: () => ({ name: "lookup_wikipedia" }), execute: async () => {
        executions += 1;
        return { ok: true, status: "ok", traceStep: "wikipedia_enrich", detail: "百科资料", response: { output: { title: "同一结果" } } };
      } };
    const tracking = createBatchTrackingState();
    const registry = new ToolRegistry().register(tool);
    const batch = await registry.executeBatch([
      { name: "lookup_wikipedia", id: "first", args: { query: "French Bulldog" } },
      { name: "lookup_wikipedia", id: "second", args: { query: "French Bulldog" } },
    ], { ...TOOL_PROFILES.identify, perToolMaxCalls: { lookup_wikipedia: 1 } }, context(), tracking, 1);
    assert.equal(executions, 1);
    assert.equal(tracking.toolCallCounts.get("lookup_wikipedia"), 1);
    assert.deepEqual(batch.toolParts.map(part => part.functionResponse?.id), ["first", "second"]);
    assert.deepEqual(batch.toolParts[0].functionResponse?.response, batch.toolParts[1].functionResponse?.response);
  });

  it("refreshes a previously completed conservation call when new iNaturalist evidence becomes available", async () => {
    const ctx = context();
    const registry = createDefaultToolRegistry();
    const tracking = createBatchTrackingState();
    const request = conservation().functionCall!;
    const first = await registry.executeBatch([request], TOOL_PROFILES.identify, ctx, tracking, 1);
    assert.equal((first.toolParts[0].functionResponse?.response?.output as { iucn_global: unknown }).iucn_global, null);
    ctx.evidence.inaturalist.push({ query: "Ailuropoda melanoleuca", coordsUsed: false, durationMs: 0, result: {
      verified: true, cached: false, matched_name: "Ailuropoda melanoleuca", taxon_id: 1,
      iucn_global: { category: "VU", taxon_name: "Ailuropoda melanoleuca", source_url: "https://www.iucnredlist.org/species/1/2" },
    } });
    const refreshed = await registry.executeBatch([request], TOOL_PROFILES.identify, ctx, tracking, 2);
    assert.equal((refreshed.toolParts[0].functionResponse?.response?.output as { iucn_global: { level: string } }).iucn_global.level, "易危");
    assert.equal(tracking.toolCallCounts.get("lookup_conservation"), 2);
  });

  it("records an isolated tool timeout as a failed attempt and still finishes dependent conservation", async () => {
    const ctx = context();
    const registry = createDefaultToolRegistry().register({ ...verifyINaturalistTool, timeoutMs: 20, execute: () => new Promise(() => {}) });
    const batch = await registry.executeBatch([conservation().functionCall!, inat().functionCall!], TOOL_PROFILES.identify, ctx, createBatchTrackingState(), 1);
    assert.equal(batch.records[1].errorCode, "TOOL_TIMEOUT");
    assert.equal(batch.records[0].status, "ok");
    assert.equal(ctx.evidence.inaturalist.length, 1);
    assert.deepEqual(ctx.evidence.inaturalist[0].result, { verified: false, reason: "timeout_or_error" });
  });
});
