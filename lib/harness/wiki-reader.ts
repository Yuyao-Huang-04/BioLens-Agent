import { z } from "zod";
import { loadArticle, type Article } from "../wikipedia-article";
import type { WikipediaLookupPlan, WikipediaLookupResult } from "../wikipedia";
import type { AgentEvidenceBag, ToolContext, ToolDefinition } from "./types";
import { trialScope } from "./trial-scope";

const budget = 10000;
const pageSize = 30;
type Session = {
  plan: WikipediaLookupPlan;
  articles: Map<string, Article>;
  offsets: Map<string, number>;
  used: number;
};
const sessions = new WeakMap<AgentEvidenceBag, Session>();

export function beginArticleLookup(ctx: ToolContext, plan: WikipediaLookupPlan): Session {
  const old = sessions.get(ctx.evidence);
  if (old && (["query_zh","query_en"] as const).every(k =>
    old.plan[k].trim().toLowerCase() === plan[k].trim().toLowerCase())) return old;
  const session = { plan, articles: new Map(), offsets: new Map(), used: old?.used ?? 0 };
  sessions.set(ctx.evidence, session);
  return session;
}

function catalog(article: Article, start: number) {
  const entries = article.sections.slice(start, start + pageSize);
  return {
    sections: entries.map(({id,title,depth,text}) => ({ id,title,depth,chars:text.length })),
    next_catalog_start: start + pageSize < article.sections.length ? start + pageSize : null,
  };
}

export async function describeArticle(session: Session, match: Extract<WikipediaLookupResult,{found:true}>,
  ctx: ToolContext, signal: AbortSignal, started: number) {
  if (trialScope.getStore()?.wiki === "summary") return { reading: "disabled" };
  const timeout = Math.min(4000, 7400 - (Date.now() - started));
  if (timeout <= 0) return { reading: "unavailable" };
  try {
    const {article,cached} = await loadArticle(match, ctx.fetchImpl, signal, timeout);
    signal.throwIfAborted();
    if (sessions.get(ctx.evidence) !== session) return { reading: "superseded" };
    session.articles.set(article.id, article);
    return {
      reading: article.sections.some(s => s.text) ? "available" : "empty",
      article_id: article.id, revision: article.revision, article_cached: cached,
      ...(!match.summary_excerpt ? {summary: article.lead} : {}),
      ...catalog(article, 0),
    };
  } catch {
    signal.throwIfAborted();
    return { reading: "unavailable" };
  }
}

const schema = z.strictObject({
  article_id: z.string().min(1).max(80),
  section_ids: z.array(z.string().regex(/^\d{1,6}$/)).min(1).max(4).optional(),
  catalog_start: z.number().int().positive().optional(),
  offset: z.number().int().positive().optional(),
  reason: z.string().trim().min(1).max(300),
}).refine(a => a.catalog_start ? !a.section_ids && !a.offset :
  !!a.section_ids && (!a.offset || a.section_ids.length === 1));

export const readWikipediaSectionsTool: ToolDefinition<z.infer<typeof schema>> = {
  name: "read_wikipedia_sections", permission: "read_local", timeoutMs: 1000, schema,
  buildDeclaration: () => ({
    name: "read_wikipedia_sections",
    description: "按需读取本次 lookup_wikipedia 已返回的词条。用 section_ids 选择 1–4 个有正文的章节，父节不含子节。续读单节传其 next_offset。翻目录只传 catalog_start、article_id 和 reason。结果仅作外部参考。",
    parametersJsonSchema: {
      type: "object", additionalProperties: false, required: ["article_id","reason"],
      properties: {
        article_id: {type:"string"}, reason:{type:"string",description:"需要补足什么信息"},
        section_ids:{type:"array",items:{type:"string"},minItems:1,maxItems:4},
        catalog_start:{type:"integer",description:"目录返回的 next_catalog_start"},
        offset:{type:"integer"},
      },
    },
  }),
  async execute(args, ctx, signal) {
    signal.throwIfAborted();
    const session = sessions.get(ctx.evidence);
    const article = session?.articles.get(args.article_id);
    const traceStep = "wikipedia_enrich";
    const fail = (detail:string) => ({
      ok:false, status:"degraded" as const, traceStep, detail, response:{output:{error:detail}},
    });
    if (!session || !article) return fail("词条不属于当前查询，沿用已核对的资料。");
    const source = {article_id: article.id, revision: article.revision, url:article.url, title:article.title};
    if (args.catalog_start) {
      if (args.catalog_start % pageSize || args.catalog_start >= article.sections.length) return fail("目录页无效。");
      return {ok:true,status:"ok",traceStep,detail:"查看后续目录",cacheHit:true,
        response:{output:{...source,...catalog(article,args.catalog_start)}}};
    }
    const selected = [...new Set(args.section_ids)].map(id => article.sections.find(s => s.id === id));
    if (!selected.length || selected.some(s => !s?.text)) return fail("章节不存在或没有独立正文。");
    if (selected.some(s => (session.offsets.get(article.id+":"+s!.id) ?? 0) !== (args.offset ?? 0)))
      return fail("章节已读取或续读位置无效。");
    const limit = Math.min(6000,budget-session.used);
    if (limit <= 0) return fail("本次正文阅读额度已用完。");
    const parts = [];
    let chars = 0;
    // Reserve space for every requested section, in model-supplied order.
    for (const [index, section] of selected.entries()) {
      if (!section || chars >= limit) break;
      const start = args.offset ?? 0;
      const share = Math.floor((limit - chars) / (selected.length - index));
      const text = section.text.slice(start,start+Math.min(2500,share));
      if (!text) continue;
      const end = start+text.length;
      session.offsets.set(article.id+":"+section.id,end);
      chars += text.length;
      parts.push({id:section.id,title:section.title,anchor:section.anchor,text,
        next_offset:end < section.text.length ? end : null});
    }
    if (!chars) return fail("没有可续读的正文。");
    session.used += chars;
    const meta = {...source,chars,section_ids:parts.map(p=>p.id),remaining:budget-session.used,
      truncated:parts.length < selected.length || parts.some(p=>p.next_offset!==null)};
    return {ok:true,status:"ok",traceStep,cacheHit:true,detail:"读取 Wikipedia 章节 "+meta.section_ids.join("、")+"，"+chars+" 字符。",
      traceOutput:{output:meta}, response:{output:{...meta,sections:parts}}};
  },
};
