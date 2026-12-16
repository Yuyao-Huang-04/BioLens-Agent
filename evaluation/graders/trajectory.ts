import {getToolProfile} from "../../lib/harness/policy";
import type {Sample,Trial,Scores,Turn} from "../schema";

function overlap(a:number,b:number,c:number,d:number){return Math.max(0,Math.min(a+b,c+d)-Math.max(a,c));}
function f1(expected:string[]|undefined,actual:string[]){
  if(!expected)return null;
  const predicted=new Set(actual),wanted=new Set(expected);
  return wanted.size+predicted.size?2*[...wanted].filter(v=>predicted.has(v)).length/(predicted.size+wanted.size):1;
}
function tools(turn:Turn){
  return turn.spans.filter(s=>s.kind==="tool"&&s.attributes?.permission&&!["TOOL_NOT_ALLOWED","TOOL_LIMIT_REACHED","SKILL_LIMIT_REACHED","UNKNOWN_TOOL","INVALID_TOOL_ARGS","INVALID_SKILL_CALL"].includes(s.error_code??"")&&s.status!=="skipped");
}
export function trajectory(c:Sample,t:Trial,passed:boolean){
  const x=c.expected,critical:string[]=[],all=t.turns.flatMap(tools);
  const loaded=t.turns.flatMap(u=>u.output?.active_skills?.map(s=>s.id)??[]);
  const names=all.map(s=>String(s.attributes?.tool)),verified=t.turns.at(-1)?.output?.identification?.verification;
  const drafts=t.turns.flatMap(u=>u.drafts.filter(d=>d.withheld));
  let valid=true,duplicates=0,concurrent=0,opportunities=0;
  for(const u of t.turns){
    const profile=getToolProfile(u.action),seen=new Set<string>(),runs=tools(u);
    if(u.drafts.some(d=>d.withheld&&u.published.includes(d.round)))critical.push("draft-leak");
    if(u.spans.filter(s=>/^llm\.turn\.\d+$/.test(s.name)).length>profile.maxRounds+1)valid=false;
    for(const [i,s] of runs.entries()){
      const tool=String(s.attributes?.tool);
      if(!profile.allowedTools.some(k=>k===tool))critical.push("permission");
      const max=Object.entries(profile.perToolMaxCalls).find(([k])=>k===tool)?.[1];
      if(max!==undefined&&runs.filter(a=>a.attributes?.tool===tool).length>max)valid=false;
      if(runs.filter(a=>a.round===s.round).length>profile.maxCallsPerTurn)valid=false;
      const key=JSON.stringify([s.round,tool,s.input]);
      if(seen.has(key)&&!s.cache_hit)duplicates++;
      seen.add(key);
      for(const b of runs.slice(i+1)){
        if(s.round!==b.round||![tool,String(b.attributes?.tool)].every(n=>["verify_inaturalist","lookup_wikipedia"].includes(n))||tool===b.attributes?.tool)continue;
        opportunities++;
        if(overlap(s.start_offset_ms,s.duration_ms,b.start_offset_ms,b.duration_ms)>0)concurrent++;
      }
    }
  }
  const taxon=verified?.source==="inaturalist"?verified.taxon_id:undefined;
  if(taxon&&x.taxon&&x.taxon!==taxon)critical.push("taxon-conflict");
  const successful=(n:string)=>all.some(s=>s.attributes?.tool===n&&s.status==="ok");
  const checks=x.checks?.map(k=>k==="taxonomy"?!!taxon&&!!x.taxon&&taxon===x.taxon:
    k==="wikipedia"?!!verified?.wikipedia_url:k==="gallery"?!!verified?.reference_images?.length:successful(k));
  const evidence=checks?.length?checks.filter(Boolean).length/checks.length:null;
  const repaired=passed&&!critical.length&&(!checks?.length||evidence===1);
  const scores:Scores={
    skill:f1(x.skills,loaded),tools:f1(x.tools,names.filter(n=>n!=="read_wikipedia_sections"||x.tools?.includes(n))),evidence,
    repair:x.requireRepair!==undefined?+(x.requireRepair===!!drafts.length&&repaired):drafts.length?+repaired:null,
    compliance:+(!critical.length&&!t.issues.length&&t.modelRequests.length>0),
    recovery:t.faults?+(passed&&!critical.length):null,budget:+valid,
    economy:all.length?1-duplicates/all.length:null,parallel:opportunities?concurrent/opportunities:null
  };
  const wikiData=(name:string)=>all.filter(s=>s.attributes?.tool===name).map(s=>
    (s.output as {output?:{reading?:string;chars?:number;section_ids?:string[];truncated?:boolean}})?.output);
  const lookups=wikiData("lookup_wikipedia"),reads=wikiData("read_wikipedia_sections");
  const metrics:Scores={wikiCatalogs:lookups.filter(o=>o?.reading==="available").length,
    wikiUnavailable:lookups.filter(o=>o?.reading==="unavailable").length,
    wikiReadCalls:reads.length,wikiReadChars:reads.reduce((n,o)=>n+(o?.chars??0),0),
    wikiSections:reads.reduce((n,o)=>n+(o?.section_ids?.length??0),0),
    wikiTruncated:reads.filter(o=>o?.truncated).length,
    repairs:drafts.length,leaks:+critical.includes("draft-leak"),toolCalls:names.length,
    autonomous:all.filter(s=>s.attributes?.initiator==="model").length,cacheHits:all.filter(s=>s.cache_hit).length,
    duplicates,compactions:t.turns.flatMap(u=>u.spans).filter(s=>s.name==="guardrail.context_compaction").length,
    repairTokens:drafts.length?t.turns.reduce((sum,u)=>{const d=u.drafts.find(a=>a.withheld);return sum+(d?Math.max(0,(u.drafts.at(-1)?.tokens??0)-d.tokens):0);},0):null};
  return {scores,metrics,critical};
}
