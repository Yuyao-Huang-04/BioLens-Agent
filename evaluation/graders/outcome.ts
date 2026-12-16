import type {Sample,Trial,Scores} from "../schema";
import {semanticChecks,type SemanticReview} from "./semantics";
import {classifyName,same} from "./names";
export {norm} from "./names";
export function outcome(c:Sample,t:Trial,review?:Parameters<typeof classifyName>[4],semanticReview?:SemanticReview){
  const end=t.turns.at(-1)!,out=end.output,x=c.expected,id=out?.identification;
  const prediction=id?.scientific_name??"",answer=out?.reply_markdown??"";
  const status=end.error?"error":out?.status??"chat";
  const ok=x.status.some(s=>s===status)&&(!end.error||end.error===x.error)&&t.turns.length===c.steps.length;
  const nameMatch=classifyName(x,end,status,prediction,review);
  const strict=nameMatch?.level==="L1",normalized=strict||nameMatch?.level==="L2";
  const species=nameMatch?.value,pending=species===null;
  const semantics=semanticChecks(c,t,semanticReview);
  const semanticPending=semantics.some(v=>v.value===null);
  const target=semantics.find(v=>v.kind==="target")?.value;
  const fine=semantics.find(v=>v.kind==="fine")?.value;
  const statements=semantics.filter(v=>v.kind==="contains"||v.kind==="forbidden");
  const recall=statements.every(v=>v.value===true);
  const textScore=statements.some(v=>v.value===null)?null:+(ok&&recall);
  const subject=(!x.category||id?.category===x.category)&&target!==false;
  const partial=status==="identified"&&id&&!species
    ? (same(x.genus,prediction) ? 0.7 : same(x.family,prediction) ? 0.4 : 0) : 0;
  const scores:Scores={
    decision:+(ok&&(status!=="needs_more_info"||!!out?.clarification_questions?.length)),
    species:!nameMatch||pending?null:species?1:partial,
    target:target!==null&&(x.target.length||x.category)?+(ok&&subject):null,
    fine:x.fine.length&&!pending&&fine!==null?+(ok&&fine===true&&(!x.names.length||species===true)):null,
    conversation:end.action==="chat"&&statements.length?textScore:null,
    memory:c.suite==="history"&&statements.length?textScore:null,
    uncertainty:["uncertain","object"].includes(c.suite)?textScore:null,
  };
  const passed=ok&&subject&&recall&&(!x.names.length||species||partial>0)&&fine!==false&&scores.decision===1;
  const metrics:Scores={strict:x.names.length?+strict:null,normalized:nameMatch?+normalized:null,
    accepted:nameMatch&&!pending?Number(species):null,semantic:nameMatch&&!pending?Number(species):null,
    namePending:nameMatch?+pending:null,
    semanticPending:semantics.length?+semanticPending:null,
    outcome:pending||semanticPending?null:+passed,answered:+(status==="identified"),gallery:id?.verification?.reference_images?.length??0};
  return {scores,metrics,status,answer,prediction,nameMatch,semantics};
}
