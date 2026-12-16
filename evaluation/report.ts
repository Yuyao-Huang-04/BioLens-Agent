import {writeFileSync} from "node:fs";
import {explorer} from "./explorer";
import {comparisons,summarize,type Rows} from "./analytics";
import {axes,criteria,save,type Config} from "./config";
const esc=(s:unknown)=>String(s??"—").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
const fmt=(n:number|null|undefined)=>n==null?"—":Number(n.toFixed(4)).toString();
function table(headers:string[],rows:unknown[][]){
  return "<table><tr>"+headers.map(h=>"<th>"+esc(h)+"</th>").join("")+"</tr>"+rows.map(r=>"<tr>"+r.map(v=>"<td>"+esc(v)+"</td>").join("")+"</tr>").join("")+"</table>";
}
function radar(values:number[]){
  const polygon=(list:number[])=>list.map((n,i)=>[120+Math.sin(i*2*Math.PI/5)*n,110-Math.cos(i*2*Math.PI/5)*n].join(",")).join(" ");
  return '<svg width="240" height="220" viewBox="0 0 240 220">'+[25,50,75,100].map(n=>'<polygon fill="none" stroke="#cadfd6" points="'+polygon(values.map(()=>n))+'"/>').join("")+
  '<polygon fill="#20856755" stroke="#106147" points="'+polygon(values)+'"/></svg>';
}
export function report(dir:string,rows:Rows,cfg:Config){
  const groups=summarize(rows,cfg),pairs=comparisons(rows);
  save(dir+"/metrics.json",groups);
  const names=rows.filter(r=>r.nameMatch).map(r=>({key:r.key,prediction:r.prediction,...r.nameMatch,trace:r.trace}));
  const checks=rows.flatMap(r=>(r.semantics??[]).map(item=>({key:r.key,...item,trace:r.trace})));
  save(dir+"/semantic-checks.json",checks);
  save(dir+"/semantic-pending.json",checks.filter(item=>item.value===null));
  save(dir+"/name-matches.json",names);
  save(dir+"/name-pending.json",names.filter(n=>n.value===null));
  save(dir+"/comparisons/paired.json",pairs);
  save(dir+"/summary.json",groups.map(g=>({variant:g.variant,n:g.n,engineering:g.engineering,user:g.user,gate:g.gate,reviewed:g.reviewed,votes:g.votes})));
  const failure=rows.filter(r=>r.metrics.outcome===0||r.errors.length||r.critical.length||r.scores.repair===0||r.scores.budget===0||r.scores.recovery===0);
  writeFileSync(dir+"/failures.jsonl",failure.map(r=>JSON.stringify(r)).join("\n"));
  save(dir+"/comparisons/repairs.json",rows.filter(r=>r.metrics.repairs).map(r=>({key:r.key,gain:r.metrics.repairGain,trace:r.trace})));
  const title="BioLens · Evaluation 2.0 / "+rows[0].mode+" / "+cfg.model+" "+cfg.thinking;
  const header=["组","任务","已评","工程","用户","合格任务成本 USD","验收状态"];
  const body=groups.map(g=>[g.variant,g.n,g.reviewed,fmt(g.engineering),fmt(g.user),fmt(g.cost),g.gate]);
  const note="学名依次展示严格、格式标准化、语义等价和待复核比例。待复核项暂不计入语义匹配率，解决前不出综合分。— 表示缺少可用证据。离线仅验证脚本行为。工具查到记录不能证明图片身份。总分仅描述本批样本，未覆盖全部指标不出总分。";
  writeFileSync(dir+"/report.md",["# "+title,note,header.join("|"),header.map(()=>"---").join("|"),...body.map(r=>r.join("|"))].join("\n"));
  const panel=(title:string,keys:string[],field:"scores"|"metrics")=>"<h2>"+title+"</h2>"+table(["指标 · 均值 (n)",...groups.map(g=>g.variant)],keys.map(k=>[k,...groups.map(g=>{
    const a=g[field][k];return fmt(a?.mean)+" ("+(a?.n??0)+")";
  })]));
  const charts=groups.map(g=>'<section><b>'+esc(g.variant)+'</b><br>'+ (g.dimensions.every(d=>d.percent!==null)?radar(g.dimensions.map(d=>d.percent!)):"")+
    g.dimensions.map(d=>'<p>'+d.label+" "+fmt(d.percent)+(d.percent===null?'<small> 缺 '+esc(d.missing.join(", "))+'</small>':' <meter max="100" value="'+d.percent+'"></meter>')+'</p>').join("")+
    '<small>双向偏好 '+esc(JSON.stringify(g.votes))+'</small></section>').join("");
  const cases=explorer(dir,rows);
  const nameTable=table(["任务","预测学名","层级","等价","评审","置信度","依据"],names.map(n=>[n.key,n.prediction,n.level,n.value===null?"待复核":n.value?"是":"否",n.reviewer,fmt(n.confidence),n.reason]));
  const html='<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+esc(title)+'</title><style>body{max-width:1120px;margin:auto;padding:24px;background:#f5f8f5;color:#183e32;font:15px/1.6 system-ui}section,table,details{background:white;border-radius:12px;padding:16px;margin:10px 0;overflow:auto}table{width:100%;text-align:left}td,th{border-bottom:1px solid #dce7df;padding:7px}summary{cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(340px,100%),1fr));gap:12px}small{color:#547269}a{color:#166344}</style><h1>'+esc(title)+'</h1>'+note+table(header,body)+
  '<div class="grid">'+charts+'</div><p>雷达图从顶部顺时针依次为 '+axes.join(" / ")+'</p>'+
  panel("任务表现",["strict","normalized","semantic","namePending","semanticPending","outcome","answered","gallery"],"metrics")+
  panel("盲评与任务质量 · 0–1",criteria.concat(["species","target","decision","conversation","fine"]),"scores")+
  "<details><summary>学名逐例判定</summary>"+nameTable+"</details>"+
  "<details><summary>名称与陈述语义判定</summary>"+table(["任务","项目","要求","通过","评审","依据"],checks.map(q=>[q.key,q.id,q.expected.join(" / "),q.value===null?"待复核":q.value?"是":"否",q.reviewer,q.reason]))+"</details>"+
  panel("Wikipedia 按需阅读",["wikiCatalogs","wikiUnavailable","wikiReadCalls","wikiReadChars","wikiSections","wikiTruncated"],"metrics")+
  panel("工具、修复与可靠性",["skill","tools","evidence","repair","compliance","recovery","safety","uncertainty","memory","budget","parallel","economy"],"scores")+
  panel("修复、成本与时延",["repairs","repairGain","leaks","critical","autonomous","toolCalls","cacheHits","modelCalls","primaryModelCalls","auxiliaryModelCalls","tokens","primaryTokens","auxiliaryTokens","usd","primaryUsd","auxiliaryUsd","latencyMs","primaryLatencyMs","auxiliaryLatencyMs","pacingMs","firstDeltaMs"],"metrics")+
  '<h2>逐例对照</h2>'+cases+'</html>';
  writeFileSync(dir+"/report.html",html);
}
