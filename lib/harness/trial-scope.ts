import { AsyncLocalStorage } from "node:async_hooks";

// Only the local evaluation runner enters a trial. HTTP input never sets these flags.
export interface TrialControl {
  wiki?: "summary" | "adaptive";
  tools: "none" | "skills" | "all";
  supplement: boolean;
  repair: boolean;
  reconcile: boolean;
  serial: boolean;
  eager: boolean;
  refresh: boolean;
  historyLimit?: number;
  snapshot: (draft: { round: number; text: string; missing: string[]; withheld: boolean; tokens: number }) => void;
}
export const trialScope = new AsyncLocalStorage<TrialControl>();
