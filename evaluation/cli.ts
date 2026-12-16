import {appendFileSync,existsSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from "node:fs";
import {parseArgs} from "node:util";
import {mode,variant,label,hash,configSchema,json,root,save,type Config} from "./config";
import {coverage,loadCases,fingerprint,prepareSampleImages,sampleImages} from "./dataset";
import {preflightMaterialImages} from "./images";
import {execute} from "./runner";
import {grade} from "./graders";
import {applyReviews,review} from "./judges/blind";
import {report} from "./report";
import {isAllowedModelId,resolveModelSpec} from "../lib/model-spec";
import type {Result} from "./schema";

function signature(paths:string[]){
  return hash(JSON.stringify(paths.flatMap(p=>readdirSync(p,{recursive:true,encoding:"utf8"})
    .filter(f=>/\.(ts|json|md|jsonl)$/.test(f)&&!f.startsWith("materials")).sort()
    .map(f=>[p+"/"+f,hash(readFileSync(p+"/"+f))]))));
}
function loadSecrets(){
  if(existsSync(".env.local"))process.loadEnvFile(".env.local");
}
async function main(){
  const {values:o,positionals}=parseArgs({allowPositionals:true,options:{
    name:{type:"string"},variants:{type:"string"},split:{type:"string"},suite:{type:"string"},id:{type:"string"},
    repeat:{type:"string"},network:{type:"boolean"},builtin:{type:"boolean"},drafts:{type:"boolean"},resume:{type:"boolean"}
  }});
  const command=positionals[0];
  if(!command||positionals.length!==1)throw Error("请指定 plan / preflight / offline / hybrid / live / review / report");
  if(command==="preflight"){
    const images=await preflightMaterialImages();
    console.table(images.map(img=>({
      image:img.name,
      mime:img.mimeType,
      preprocessed:img.preprocessed,
      origBytes:img.originalBytes,
      evalBytes:img.effectiveBytes,
      size:img.effectiveWidth&&img.effectiveHeight?`${img.effectiveWidth}x${img.effectiveHeight}`:"-",
      origHash:img.originalHash.slice(0,12),
      evalHash:img.effectiveHash.slice(0,12),
    })));
    return;
  }
  if(command==="plan"){console.table(coverage(loadCases(o.builtin)));return;}
  const dir="eval-results/"+label.parse(o.name);
  if(command==="review"||command==="report"){
    const cfg=configSchema.parse(json(dir+"/config.json"));
    const rows:Result[]=readFileSync(dir+"/results.jsonl","utf8").trim().split("\n").filter(Boolean).map(s=>JSON.parse(s));
    const manifest=json(dir+"/manifest.json") as {jobs:number};
    if(!rows.length||rows.length!==manifest.jobs)throw Error("存在未完成任务，不生成整批评分");
    for(const r of rows){
      if(r.key!==[label.parse(r.id),variant.parse(r.variant),r.repeat].join(".")||!Number.isSafeInteger(r.repeat)||r.trace!=="traces/"+r.key+".json")throw Error("结果路径无效");
    }
    if(command==="review"){
      if(!o.network||!cfg.judge||rows.some(r=>r.mode==="offline"))throw Error("需要真实任务、评审模型和 --network");
      loadSecrets();
      await review(dir,rows,cfg,!!o.drafts);
    }
    report(dir,applyReviews(dir,rows),cfg);return;
  }
  const m=mode.parse(command);
  if(m!=="offline"&&(!o.network||o.builtin)) throw Error("网络实验须显式传入 --network 且不能使用示例脚本");
  if(existsSync(dir)&&!o.resume)throw Error("运行名已存在，请更换名称");
  if(o.resume&&!existsSync(dir+"/manifest.json"))throw Error("未找到可恢复的运行目录");
  const cfg:Config=configSchema.parse(m==="offline"&&o.builtin?
    {model:"gemini-3.5-flash-lite",thinking:"MEDIUM"}:json(root+"/models.json"));
  if(m==="hybrid"&&!existsSync(root+"/responses.json"))throw Error("请先准备冻结的工具响应 responses.json");
  if(m!=="offline"){
    loadSecrets();
    if(!process.env.GEMINI_API_KEY)throw Error("缺少 GEMINI_API_KEY");
  }
  if(!isAllowedModelId(cfg.model)||resolveModelSpec(cfg.model,{thinkingLevel:cfg.thinking}).thinkingLevel!==cfg.thinking)throw Error("不支持的模型或思考档位");
  const variants=[...new Set((o.variants??"F").split(",").map(s=>variant.parse(s)))];
  const repeat=Number(o.repeat??1);
  if(!Number.isInteger(repeat)||repeat<1||repeat>50)throw Error("重复次数应在 1–50 内");
  const all=loadCases(o.builtin);
  const selected=all.filter(c=>c.split===(o.split??"development")&&(!o.suite||o.suite.split(",").includes(c.suite))&&
    (!o.id||o.id.split(",").includes(c.id))&&(m==="offline"?c.steps.every(s=>s.replies?.length):!c.offlineOnly)&&
    (m!=="live"||!c.fault));
  if(!selected.length)throw Error("未找到匹配任务");
  await prepareSampleImages(selected);
  const jobs=selected.flatMap((c,i)=>Array.from({length:repeat},(_,j)=>{
    const offset=(i+j)%variants.length;
    return [...variants.slice(offset),...variants.slice(0,offset)].map(v=>({c,v,repeat:j+1}));
  }).flat());
  const manifest={version:2,created:new Date().toISOString(),mode:m,variants,repeat,split:o.split??"development",
    jobs:jobs.length,inputs:selected.map(c=>({id:c.id,group:c.group,hash:fingerprint(c),images:sampleImages(c)})),
    planned:coverage(all),app:signature(["app/api","lib"]),skills:signature(["skills"]),evaluation:signature(["evaluation"]),
    fixtures:existsSync(root+"/responses.json")?hash(readFileSync(root+"/responses.json")):null};
  const rows:Result[]=[];
  const doneKeys=new Set<string>();
  if(o.resume){
    const prevCfg=configSchema.parse(json(dir+"/config.json"));
    if(JSON.stringify(prevCfg)!==JSON.stringify(cfg))throw Error("恢复失败：模型或限速配置已改变");
    const prevManifest=json(dir+"/manifest.json") as typeof manifest & {resumes?:Array<{at:string;completedBefore:number}>};
    if(prevManifest.mode!==manifest.mode||JSON.stringify(prevManifest.variants)!==JSON.stringify(manifest.variants)||
      prevManifest.repeat!==manifest.repeat||prevManifest.split!==manifest.split||prevManifest.jobs!==manifest.jobs||
      JSON.stringify(prevManifest.inputs)!==JSON.stringify(manifest.inputs))
      throw Error("恢复失败：任务集或实验参数与原批次不一致");
    if(existsSync(dir+"/results.jsonl")){
      for(const line of readFileSync(dir+"/results.jsonl","utf8").split(/\r?\n/).filter(Boolean)){
        const r=JSON.parse(line) as Result;
        if(!doneKeys.has(r.key)){doneKeys.add(r.key);rows.push(r);}
      }
    }
    const resumes=[...(prevManifest.resumes??[]),{at:new Date().toISOString(),completedBefore:rows.length}];
    save(dir+"/manifest.json",{...prevManifest,resumes});
    console.log(`恢复批次 ${o.name}：已完成 ${rows.length}/${jobs.length}，继续执行剩余 ${jobs.length-rows.length} 项`);
  }else{
    mkdirSync("eval-results",{recursive:true});
    mkdirSync(dir);
    for(const sub of ["traces","reviews","comparisons"])mkdirSync(dir+"/"+sub);
    save(dir+"/config.json",cfg);save(dir+"/manifest.json",manifest);
  }
  for(const {c,v,repeat:n} of jobs){
    const key=[c.id,v,n].join(".");
    if(doneKeys.has(key))continue;
    const trial=await execute(c,m,v,cfg);
    const row=grade(c,trial,m,v,n,cfg);
    save(dir+"/"+row.trace,{sample:c,trial});
    appendFileSync(dir+"/results.jsonl",JSON.stringify(row)+"\n");
    doneKeys.add(row.key);
    rows.push(row);console.log(rows.length+"/"+jobs.length,row.key,row.status);
  }
  const template={scores:{accuracy:null,depth:null,help:null,complete:null,relevant:null,grounded:null,visual:null,safety:null,conversation:null},
    claims:[],critical:[],reason:""};
  save(dir+"/reviews/template.json",template);
  writeFileSync(dir+"/candidates.jsonl",rows.filter(r=>r.metrics.outcome===0&&manifest.split==="development").map(r=>JSON.stringify({key:r.key,trace:r.trace})).join("\n"));
  report(dir,applyReviews(dir,rows),cfg);
  console.log(dir+"/report.html");
}
main().catch(e=>{console.error(e instanceof Error?e.message:"评估中断");process.exitCode=1;});
