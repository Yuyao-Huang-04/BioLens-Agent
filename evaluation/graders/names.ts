import {z} from "zod";
import type {Sample,Turn} from "../schema";

export const norm=(s:string)=>s.trim().replace(/\s+/g," ").toLowerCase();
export const same=(a:string[],s:string)=>a.some(n=>norm(n)===norm(s));
export const verdict=z.object({
  decision:z.enum(["same","different","uncertain"]),
  confidence:z.number().min(0).max(1),
  reason:z.string().trim().min(1).max(1200)
}).strict();
export type Verdict=z.infer<typeof verdict>;
export type NameResult={
  level:"L1"|"L2"|"L3"|"L4"|"missing"|"partial";
  value:boolean|null;
  reason:string;
  reviewer?:"model"|"human";
  confidence?:number;
};

function clean(s:string,keepPeriod=false){
  return s.normalize("NFKC").trim().replace(/[*_\x60]+/g," ").trim()
    .replace(keepPeriod? /[,;。]+$/u : /[.,;。]+$/u,"").trim().replace(/\s+/g," ");
}
// Only recognize bounded author forms after an entire reference name.
// A third epithet, cultivar, hybrid marker or open identification stays intact.
const author=/^(?:\([A-ZÀ-Þ][\p{L}.'’ &,-]*(?:\d{4})?\)(?:\s+[A-ZÀ-Þ][\p{L}.'’ &,-]*)?|(?:[A-ZÀ-Þ][\p{L}-]*\.)+(?:\s+[A-ZÀ-Þ][\p{L}-]*\.)*|[A-ZÀ-Þ][\p{L}-]+,?\s+\d{4})(?:,?\s+\d{4})?$/u;
export function formatted(reference:string,input:string){
  const ref=clean(reference),candidate=clean(input);
  if(!ref||!candidate)return false;
  const variants=[ref];
  if(/^[a-z-]+ [a-z-]+$/i.test(ref))variants.push(ref.replace(" ",""));
  return variants.some(v=>{
    if(norm(candidate)===norm(v))return true;
    if(!/^[a-z-]+ [a-z-]+$/i.test(ref)||!norm(candidate).startsWith(norm(v)+" "))return false;
    const suffix=clean(input,true).slice(v.length).trim();
    if(suffix.length>120||/\s[a-z]/.test(suffix))return false;
    return !/\b(?:ssp|subsp|var|forma|f|cv|cf|aff|sp|group)\b/i.test(suffix)&&author.test(suffix);
  });
}

export function classifyName(x:Sample["expected"],turn:Turn,status:string,prediction:string,
  review?:{reviewer:"model"|"human";verdict:Verdict}):NameResult|undefined {
  if(!x.names.length)return;
  if(status!=="identified"||!prediction.trim())return {level:"missing",value:false,reason:"无已辨识学名"};
  if(same(x.names,prediction))return {level:"L1",value:true,reason:"规范学名匹配"};
  if(x.names.some(n=>formatted(n,prediction)))return {level:"L2",value:true,reason:"格式或命名人差异"};
  if(x.aliases.some(n=>formatted(n,prediction)))return {level:"L3",value:true,reason:"样本已确认的同义名"};
  if(same(x.genus,prediction)||same(x.family,prediction))
    return {level:"partial",value:false,reason:"按样本允许的上级分类计部分分"};
  const verification=turn.output?.identification?.verification;
  // A search hit alone is unsafe: the client may fall back to the first result.
  if(x.taxon && verification?.source==="inaturalist" && verification.taxon_id===x.taxon &&
    turn.spans.some(s=>{
      const o=(s.output as {output?:Record<string,unknown>}|undefined)?.output;
      return s.kind==="tool"&&s.attributes?.tool==="verify_inaturalist"&&s.status==="ok"&&
        o?.verified===true&&o.taxon_id===x.taxon&&o.rank==="species"&&typeof o.matched_name==="string"&&
        formatted(o.matched_name,prediction)&&x.names.some(n=>/^[a-z-]+ [a-z-]+$/i.test(clean(n)));
    }))return {level:"L3",value:true,reason:"标准 Taxon ID 与返回的种级学名均吻合"};
  if(!review)return {level:"L4",value:null,reason:"等待学名评审"};
  const {decision,reason,confidence}=review.verdict;
  const pending=decision==="uncertain"||(review.reviewer==="model"&&confidence<0.9);
  return {level:"L4",value:pending?null:decision==="same",reason,confidence,reviewer:review.reviewer};
}
