import { z } from "zod";
import { label, quotas, type Variant, type Mode } from "./config";
import { evalImagePathSchema, type EvalImageInfo } from "./images";
import type { AgentChatResponse, AgentIdentifyResponse, TraceSpan } from "../lib/schema";
import type { TrialControl } from "../lib/harness/trial-scope";

const strings=z.array(z.string().min(1));
const step=z.object({
  action:z.enum(["identify","chat"]), question:z.string().default(""),
  images:z.array(evalImagePathSchema).max(3).default([]),
  replies:z.array(z.union([z.string(),z.object({http:z.number().int().min(400).max(599)}),
    z.object({calls:z.array(z.object({name:z.string(),args:z.record(z.string(),z.unknown())}))})])).optional()
}).strict();
export const sample=z.object({
  id:label, group:label, suite:z.enum(Object.keys(quotas) as [keyof typeof quotas,...(keyof typeof quotas)[]]),
  split:z.enum(["development","test"]), steps:z.array(step).min(1),
  history:z.array(z.object({role:z.enum(["user","assistant"]),content:z.string()})).default([]),
  compactAt:z.number().positive().optional(),
  fault:z.enum(["inat503","wiki429","commons503","all503","timeout","empty"]).optional(),
  offlineOnly:z.boolean().default(false),
  expected:z.object({
    status:z.array(z.enum(["identified","needs_more_info","not_organism","chat","error"])).min(1),
    category:z.string().optional(), names:strings.default([]), aliases:strings.default([]),
    genus:strings.default([]),family:strings.default([]),taxon:z.number().int().positive().optional(),
    target:strings.default([]),fine:strings.default([]),contains:strings.default([]), forbidden:strings.default([]),
    skills:strings.optional(),tools:strings.optional(),checks:strings.optional(),
    requireRepair:z.boolean().optional(),error:z.string().optional(),
    facts:strings.default([]), sources:strings.default([]), criticalPatterns:strings.default([])
  }).strict()
}).strict();
export type Sample=z.infer<typeof sample>;
export type Step=Sample["steps"][number];
export type Snapshot=Parameters<TrialControl["snapshot"]>[0] & {elapsed:number};
export type { EvalImageInfo };
export type ModelCallRole = "primary" | "auxiliary";
export type ModelCallPurpose = "identify" | "chat" | "commons_image_review";
export interface ModelRequestUsage {
  prompt_tokens: number;
  candidates_tokens: number;
  thoughts_tokens: number;
  total_tokens: number;
  estimated?: boolean;
}
export interface ModelRequestRecord {
  role: ModelCallRole;
  purpose: ModelCallPurpose;
  model: string;
  thinking?: string;
  expectedThinking?: string;
  hash: string;
  status?: number;
  latencyMs?: number;
  pacingMs?: number;
  usage?: ModelRequestUsage;
}
export interface ModelUsageSummary {
  calls: number;
  tokens: number | null;
  promptTokens: number | null;
  candidatesTokens: number | null;
  thoughtsTokens: number | null;
  latencyMs: number;
  usd: number | null;
}
export interface ModelUsageBreakdown {
  primary: ModelUsageSummary;
  auxiliary: ModelUsageSummary;
  total: ModelUsageSummary;
  byPurpose: Partial<Record<ModelCallPurpose, ModelUsageSummary>>;
}
export interface Turn {
  action:Step["action"]; spans:TraceSpan[]; drafts:Snapshot[]; published:number[];
  output?:Omit<AgentIdentifyResponse | AgentChatResponse,"thinking_summary" | "trace_spans" | "pipeline_trace"> & Partial<Pick<AgentIdentifyResponse,"status"|"identification"|"clarification_questions">>;
  error?:string; firstMs?:number; elapsed:number;
}
export interface Trial {
  turns:Turn[]; requests:string[]; attempts:number; waiting:number; faults:number; elapsed:number;
  issues:string[]; modelRequests:ModelRequestRecord[]; images?:EvalImageInfo[];
}
export type Scores=Record<string,number|null>;
export interface Result {
  semantics?:import('./graders/semantics').SemanticCheck[];
  nameMatch?:import('./graders/names').NameResult;
  modelUsage?:ModelUsageBreakdown;
  id:string; key:string; group:string; suite:string; variant:Variant; repeat:number; mode:Mode;
  status:string; answer:string; prediction:string; scores:Scores; metrics:Scores;
  critical:string[]; errors:string[]; trace:string; inputHash:string;
}
