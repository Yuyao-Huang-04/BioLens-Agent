import assert from "node:assert/strict";
import { beforeEach, it } from "node:test";
import { createBatchTrackingState, createDefaultToolRegistry, createEmptyEvidenceBag, TOOL_PROFILES } from "../lib/harness";
import { TraceCollector } from "../lib/harness/trace";
import { clearWikipediaCache } from "../lib/wikipedia";
import { clearArticleCache } from "../lib/wikipedia-article";
import { trialScope } from "../lib/harness/trial-scope";
import { controls } from "../evaluation/experiment";
import { trajectory } from "../evaluation/graders/trajectory";
import { sample } from "../evaluation/schema";

beforeEach(() => { clearArticleCache(); clearWikipediaCache(); });

const lookup = {query_zh:"示例", query_en:"Example", preferred_language:"en", reason:"check"};
const read = {article_id:"en-21-42",section_ids:["2"],reason:"inspect"};
const html = '<p>lead</p><h2>Unusual</h2><p>unselected</p><h3 id="a">Any title</h3><p>chosen<script>hidden</script></p>';
function setup(text=html, revision=42) {
  const registry = createDefaultToolRegistry(), tracking = createBatchTrackingState();
  const traceCollector = new TraceCollector({name:"test"});
  const requests:string[]=[];
  const ctx = {
    profile:"chat" as const, evidence:createEmptyEvidenceBag(), maxSkills:4, catalog:[], loadedSkills:new Map(),
    traceCollector,fetchImpl:async (input:RequestInfo | URL) => {
      requests.push(String(input));
      if (String(input).endsWith("/Other")) return Response.json({title:"Other",extract:"other",pageid:22,revision:"43"});
      if (String(input).includes("/page/summary/"))
        return Response.json({title:"Example",extract:"summary",pageid:21,revision:"42"});
      return Response.json({parse:{title:"Example",pageid:21,revid:revision,text}});
    },
  };
  let round=0;
  async function call(name:string,args:Record<string,unknown>) {
    const batch=await registry.executeBatch([{name,args}],TOOL_PROFILES.chat,ctx,tracking,++round);
    return batch.toolParts[0].functionResponse?.response?.output as Record<string,unknown>;
  }
  return {call,requests,traceCollector};
}

it("exposes summary and catalog, then only model-selected text, with evaluation metadata",async()=>{
  const {call,requests,traceCollector}=setup();
  const first=await call("lookup_wikipedia",lookup);
  assert.equal(first.summary,"summary");
  assert.equal(first.article_id,read.article_id);
  assert.match(requests[1],/oldid=42/);
  assert.match(JSON.stringify(first),/Any title/);
  assert.doesNotMatch(JSON.stringify(first),/chosen|unselected/);
  const output=await call("read_wikipedia_sections",read);
  assert.match(JSON.stringify(output),/chosen/);
  assert.doesNotMatch(JSON.stringify(output),/hidden|unselected/);
  assert.equal(requests.length,2);
  const spans=traceCollector.getSpans();
  assert.doesNotMatch(JSON.stringify(spans),/chosen|unselected/);
  const c=sample.parse({id:"a",group:"a",suite:"identify",split:"development",steps:[{action:"chat"}],
    expected:{status:["chat"],tools:["lookup_wikipedia"]}});
  const result=trajectory(c,{turns:[{action:"chat",spans,drafts:[],published:[],elapsed:0}],
    requests,attempts:0,waiting:0,elapsed:0,faults:0,issues:[],modelRequests:[]},true);
  assert.equal(result.metrics.wikiReadChars,6);
  assert.equal(result.metrics.wikiCatalogs,1);
  assert.equal(result.scores.tools,1);
});

it("blocks cross-run and old candidate reads, even when the page is cached",async()=>{
  const a=setup(),b=setup();
  await a.call("lookup_wikipedia",lookup);
  assert.ok((await b.call("read_wikipedia_sections",read)).error);
  assert.equal((await b.call("lookup_wikipedia",lookup)).article_cached,true);
  assert.equal(b.requests.length,0);
  await a.call("lookup_wikipedia",{...lookup,query_en:"Other",query_zh:"其他"});
  assert.ok((await a.call("read_wikipedia_sections",read)).error);
});

it("preserves the summary on a revision mismatch",async()=>{
  const first=await setup(html,43).call("lookup_wikipedia",lookup);
  assert.equal(first.reading,"unavailable");
  assert.equal(first.summary,"summary");
  assert.ok(!first.article_id);
});

it("isolates summary-only evaluation from the full article endpoint",async()=>{
  const {call,requests}=setup();
  const first=await trialScope.run(controls("wiki-summary",()=>{}),()=>call("lookup_wikipedia",lookup));
  assert.equal(first.summary,"summary");
  assert.equal(first.reading,"disabled");
  assert.equal(requests.length,1);
});

it("bounds long sections and resumes at the returned offset without repeating text",async()=>{
  const {call}=setup("<h2>Custom</h2>"+"x".repeat(2500)+"tail");
  await call("lookup_wikipedia",lookup);
  const args={...read,section_ids:["1"]};
  const part=await call("read_wikipedia_sections",args);
  assert.equal(part.chars,2500);
  assert.equal(part.truncated,true);
  const rest=await call("read_wikipedia_sections",{...args,offset:2500});
  assert.equal(rest.chars,4);
  assert.match(JSON.stringify(rest),/tail/);
});

it("shares the reading budget across four chosen sections and enforces the run cap",async()=>{
  const {call}=setup(Array.from({length:8},(_,i)=>"<h2>"+i+"</h2>"+"x".repeat(3000)).join(""));
  await call("lookup_wikipedia",lookup);
  const first=await call("read_wikipedia_sections",{...read,section_ids:["4","2","3","1"]});
  assert.deepEqual(first.section_ids,["4","2","3","1"]);
  assert.equal(first.chars,6000);
  const last=await call("read_wikipedia_sections",{...read,section_ids:["5","6","7","8"]});
  assert.equal(last.chars,4000);
  assert.equal(last.remaining,0);
});
