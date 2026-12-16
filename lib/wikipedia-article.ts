import { splitArticle, type WikiSection } from "./wikipedia-parser";
import type { WikipediaLookupResult } from "./wikipedia";

type Match=Extract<WikipediaLookupResult,{found:true}>;
export type Article={id:string; title:string; revision:number; url:string; language:string; lead:string; sections:WikiSection[]};
const cache=new Map<string,{expires:number; article:Article}>();
export function clearArticleCache(){cache.clear();}
const maxBytes=4*1024*1024;
async function boundedJson(res:Response){
  if(!res.ok||!res.body||Number(res.headers.get("content-length"))>maxBytes){
    await res.body?.cancel();
    throw Error("article_http_"+res.status);
  }
  const reader=res.body.getReader(), decoder=new TextDecoder();
  let bytes=0,text="";
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      bytes+=value.byteLength;
      if(bytes>maxBytes){await reader.cancel();throw Error("article_too_large");}
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode()) as {parse?:{title?:string;pageid?:number;revid?:number;text?:string;properties?:Record<string,unknown>}};
  }finally{reader.releaseLock();}
}
export async function loadArticle(match:Match,fetchImpl:typeof fetch,signal:AbortSignal,timeout:number){
  const key=[match.language,match.page_id??match.title,match.revision??"latest"].join(":");
  const cached=cache.get(key);
  if(cached&&cached.expires>Date.now())return {article:cached.article,cached:true};
  const domain="https://"+match.language+".wikipedia.org";
  const q=new URLSearchParams({action:"parse",format:"json",formatversion:"2",prop:"text|revid|properties",disableeditsection:"1",disabletoc:"1"});
  if(match.revision)q.set("oldid",String(match.revision));
  else if(match.page_id)q.set("pageid",String(match.page_id));
  else q.set("page",match.canonical_title??match.title);
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,Math.floor(timeout)))]);
  const res=await fetchImpl(domain+"/w/api.php?"+q,{signal:deadline,redirect:"error",
    headers:{Accept:"application/json","User-Agent":"BioLensAgent/2.0 (+https://github.com/biolens-agent)"}});
  const {parse:p}=await boundedJson(res);
  deadline.throwIfAborted();
  const normalize=(s:string)=>s.replace(/_/g," ").trim().toLowerCase();
  if(!p?.revid||!Number.isSafeInteger(p.revid)||!p.pageid||!Number.isSafeInteger(p.pageid)||
    !p.title||typeof p.text!=="string"||!p.text||Object.hasOwn(p.properties??{},"disambiguation")||
    (match.revision&&p.revid!==match.revision)||(match.page_id?p.pageid!==match.page_id:
    normalize(p.title)!==normalize(match.canonical_title??match.title)))throw Error("article_mismatch");
  const article:Article={id:[match.language,p.pageid,p.revid].join("-"),title:match.title,
    url:domain+"/w/index.php?oldid="+p.revid,revision:p.revid,language:match.language,...splitArticle(p.text,match.language)};
  deadline.throwIfAborted();
  if(!article.lead&&!article.sections.some(s=>s.text))throw Error("article_empty");
  if(cache.size>=32)cache.delete(cache.keys().next().value!);
  cache.set(key,{article,expires:Date.now()+3600000});
  return {article,cached:false};
}
