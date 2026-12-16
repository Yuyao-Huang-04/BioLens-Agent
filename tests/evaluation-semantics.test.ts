import {it} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {sample,type Trial} from "../evaluation/schema";
import {configSchema,save,json} from "../evaluation/config";
import {grade} from "../evaluation/graders";
import {outcome} from "../evaluation/graders/outcome";
import {parseSemantic,semanticInput} from "../evaluation/graders/semantics";
import {applyReviews} from "../evaluation/judges/blind";
import {report} from "../evaluation/report";

const cfg=configSchema.parse({model:"gemini-3.5-flash-lite",thinking:"MEDIUM"});
function fixture(expectations:Record<string,string[]>,answer:string,common?:string){
  const action=common?"identify":"chat";
  const c=sample.parse({id:"example",group:"synthetic",suite:"identify",split:"development",steps:[{action}],
    expected:{status:[common?"identified":"chat"],...expectations}});
  const t={turns:[{action,drafts:[],published:[],elapsed:1,spans:[],
    output:{reply_markdown:answer,...(common?{status:"identified",identification:{common_name:common}}:{})}}],
    requests:[],attempts:1,waiting:0,elapsed:1,faults:0,issues:[],modelRequests:[]} as unknown as Trial;
  return {c,t};
}
const result=(id:string,decision:string,confidence=0.98)=>({id,decision,confidence,reason:"模拟语义评审"});
it("accepts explicit names and defers partial names, aliases and breed hierarchy",()=>{
  for(const [target,actual,decision] of [["桔梗","洋桔梗","fail"],["桔梗","桔梗花","pass"],["玩具贵宾犬","贵宾犬","fail"]]){
    const key=actual==="贵宾犬"?"fine":"target";
    const {c,t}=fixture({[key]:[target]},"",actual);
    const before=outcome(c,t);
    assert.equal(before.metrics.outcome,null);
    const review=parseSemantic({checks:[result(key,decision)]},before.semantics,"model");
    assert.equal(outcome(c,t,undefined,review).metrics.outcome,+(decision==="pass"));
  }
  const {c,t}=fixture({target:["桔梗","其他接受名"]},"","桔梗");
  assert.equal(outcome(c,t).metrics.outcome,1);
});
it("requires complete unique judgments for both required and forbidden statements",()=>{
  const {c,t}=fixture({contains:["不能确认"],forbidden:["确定是桔梗"]},"有人说确定是桔梗，但当前无法判断。");
  const before=outcome(c,t);
  assert.equal(before.metrics.outcome,null);
  const req=semanticInput(c,t,before.semantics);
  assert.equal(req.checks.length,2);
  const a=result("contains-0","pass"),b=result("forbidden-0","pass");
  for(const checks of [[a],[a,a],[a,b,result("extra","fail")]])
    assert.throws(()=>parseSemantic({checks},before.semantics,"model"));
  const review=parseSemantic({checks:[b,a]},before.semantics,"model");
  assert.equal(outcome(c,t,undefined,review).scores.conversation,1);
});
it("does not auto-pass negation or let overall quality overwrite a semantic failure",()=>{
  const {c,t}=fixture({contains:["有毒"]},"没有毒");
  const dir=mkdtempSync(join(tmpdir(),"biolens-semantic-"));
  try{
    for(const folder of ["reviews","traces","comparisons"])mkdirSync(join(dir,folder));
    const row=grade(c,t,"offline","F",1,cfg);
    assert.equal(row.metrics.outcome,null);
    save(join(dir,row.trace),{sample:c,trial:t});
    const base=join(dir,"reviews",row.key);
    save(base+".json",{scores:{accuracy:5,depth:5,help:5,complete:5,relevant:5,grounded:5,visual:null,safety:5,conversation:5},
      reason:"test",claims:[],critical:[]});
    save(base+".semantic.json",{checks:[result("contains-0","pass",0.6)]});
    const pending=applyReviews(dir,[row]);
    assert.equal(pending[0].scores.conversation,null);
    report(dir,pending,cfg);
    assert.equal((json(join(dir,"semantic-pending.json")) as unknown[]).length,1);
    save(base+".semantic.human.json",{checks:[result("contains-0","fail")]});
    const final=applyReviews(dir,[row]);
    assert.equal(final[0].metrics.outcome,0);
    assert.equal(final[0].scores.conversation,0);
    report(dir,final,cfg);
    assert.deepEqual(json(join(dir,"semantic-pending.json")),[]);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
