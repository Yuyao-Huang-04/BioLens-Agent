import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentEvidenceBag } from "./types";

/** CLI-only instrumentation. Never constructed from a request or a model response. */
export type Experiment = {
  capabilities: "none" | "skills" | "all";
  companions: boolean;
  repair: boolean;
  reconcile: boolean;
  eager?: boolean;
  serial?: boolean;
  refresh?: boolean;
  noCompaction?: boolean;
  compactAt?: number;
  onAnswer: (turn: {
    round: number;
    text: string;
    draft: boolean;
    missing: string[];
    tokens: number;
    evidence: AgentEvidenceBag;
    skills: string[];
  }) => void;
};
export const experimentScope = new AsyncLocalStorage<Experiment>();
