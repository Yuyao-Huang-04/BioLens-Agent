import {it} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {sample,type Trial} from "../evaluation/schema";
import {configSchema,save,json} from "../evaluation/config";
import {grade} from "../evaluation/graders";
import {outcome} from "../evaluation/graders/outcome";
import {applyReviews} from "../evaluation/judges/blind";
import {report} from "../evaluation/report";

const c=sample.parse({id:"test",group:"test",suite:"identify",split:"development",steps:[{action:"identify"}],
  expected:{status:["identified"],names:["Platycodon grandiflorus"],aliases:["Testus alias"],taxon:123,genus:["Platycodon"]}});
const cfg=configSchema.parse({model:"gemini-3.5-flash-lite",thinking:"MEDIUM"});
function trial(name:string,matched?:string):Trial{
  return {turns:[{action:"identify",drafts:[],published:[],elapsed:1,
    output:{status:"identified",reply_markdown:"test",identification:{scientific_name:name,common_name:"桔梗花",
      verification:{source:"inaturalist",taxon_id:123}}},
    spans:matched?[{kind:"tool",status:"ok",attributes:{tool:"verify_inaturalist"},
      output:{output:{verified:true,matched_name:matched,taxon_id:123,rank:"species"}}}]:[]}],
    requests:[],attempts:1,waiting:0,elapsed:1,faults:0,issues:[],modelRequests:[]} as unknown as Trial;
}
it("keeps historical strict scoring and separates safe presentation differences",()=>{
  const a=outcome(c,trial(" PLATYCODON   grandiflorus "));
  assert.equal(a.metrics.strict,1);
  for(const name of ["Platycodongrandiflorus","*Platycodon grandiflorus*.","Platycodon grandiflorus (Jacq.) A.DC.",
    "Platycodon grandiflorus L.","Platycodon grandiflorus (L.) Hook.","Platycodon grandiflorus。"]){
    const r=outcome(c,trial(name));
    assert.deepEqual([r.metrics.strict,r.metrics.normalized,r.metrics.semantic,r.metrics.outcome],[0,1,1,1],name);
  }
});
it("requires confirmed aliases or a species-level name bound to the reference ID",()=>{
  assert.equal(outcome(c,trial("Testus alias.")).nameMatch?.level,"L3");
  assert.equal(outcome(c,trial("Testus example","Testus example")).nameMatch?.level,"L3");
  assert.equal(outcome(c,trial("Testus typo","Testus example")).metrics.semantic,null);
  assert.equal(outcome(c,trial("Platycodon")).scores.species,0.7);
  assert.equal(outcome(c,trial("")).scores.species,0);
});
it("does not strip third epithets, uncertain IDs, hybrids or cultivars",()=>{
  for(const suffix of [" var. alba"," alba"," subsp. alba"," 'Blue'"," × Other"," cf."," (Other species)"]){
    const r=outcome(c,trial(c.expected.names[0]+suffix));
    assert.equal(r.metrics.semantic,null,suffix);
    assert.equal(r.metrics.outcome,null);
  }
});
it("applies L4 regrading, reports uncertainty and prioritizes a separate human decision",()=>{
  const dir=mkdtempSync(join(tmpdir(),"biolens-name-"));
  try{
    for(const p of ["reviews","traces","comparisons"])mkdirSync(join(dir,p));
    const t=trial("Testus unresolved"),row=grade(c,t,"offline","F",1,cfg);
    save(join(dir,row.trace),{sample:c,trial:t});
    const base=join(dir,"reviews",row.key+".name");
    const decision={decision:"same",confidence:0.85,reason:"test"};
    save(base+".json",decision);
    const pending=applyReviews(dir,[row]);
    report(dir,pending,cfg);
    assert.equal((json(join(dir,"name-pending.json")) as unknown[]).length,1);
    assert.equal(pending[0].scores.species,null);
    save(base+".json",{...decision,confidence:0.96});
    const approved=applyReviews(dir,[row])[0];
    assert.equal(approved.metrics.outcome,1);
    assert.equal(approved.scores.species,1);
    assert.equal(approved.metrics.strict,0);
    save(base+".human.json",{...decision,decision:"different",confidence:1});
    const final=applyReviews(dir,[row]);
    assert.equal(final[0].metrics.outcome,0);
    assert.equal(final[0].scores.species,0);
    report(dir,final,cfg);
    assert.deepEqual(json(join(dir,"name-pending.json")),[]);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
