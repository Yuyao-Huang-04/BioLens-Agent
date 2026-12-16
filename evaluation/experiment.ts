import type { TrialControl } from "../lib/harness/trial-scope";
import type { Variant } from "./config";
export function controls(v:Variant, snapshot:TrialControl["snapshot"], compactAt?:number):TrialControl {
  const stage=v.length===1?v:"F";
  return {wiki:v==="wiki-summary"?"summary":"adaptive",tools:stage==="A"?"none":stage==="B"?"skills":"all",
    supplement:stage>="D" && v!=="no-companions", repair:stage>="E" && v!=="no-repair",
    reconcile:stage==="F", eager:v==="eager",serial:v==="serial",refresh:v==="refresh",
    historyLimit:v==="raw-history"?Number.MAX_SAFE_INTEGER:compactAt,snapshot};
}
