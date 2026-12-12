import { z } from "zod";
import type { AgentChatResponse, AgentIdentifyResponse, TraceSpan } from "../lib/schema";
import type { Experiment } from "../lib/harness/experiment";

export const Mode = z.enum(["offline", "hybrid", "live"]);
export type Mode = z.infer<typeof Mode>;
export const Variant = z.enum([
  "A",
  "B",
  "C",
  "D",
  "E",
  "F",
  "eager",
  "serial",
  "no-repair",
  "no-companions",
  "refresh",
  "raw-history",
]);
export type Variant = z.infer<typeof Variant>;
export function configuration(v: Variant): Omit<Experiment, "onAnswer"> {
  const stage = v.length === 1 ? v : "F";
  return {
    capabilities: stage === "A" ? "none" : stage === "B" ? "skills" : "all",
    companions: stage >= "D" && v !== "no-companions",
    repair: stage >= "E" && v !== "no-repair",
    reconcile: stage === "F",
    eager: v === "eager",
    serial: v === "serial",
    refresh: v === "refresh",
    noCompaction: v === "raw-history",
  };
}
export const Label = z.string().regex(/^[A-Za-z0-9][\w-]{0,90}$/);
const category = z.enum(["animal", "plant", "insect", "fungi"]);
export const EvalCase = z
  .object({
    id: Label,
    suite: Label,
    split: z.enum(["development", "test", "regression"]),
    script: Label,
    offlineOnly: z.boolean(),
    image: z
      .string()
      .regex(/^[a-f0-9]{16}\.jpg$/)
      .optional(),
    note: z.string().optional(),
    compactAt: z.number().int().positive().optional(),
    messages: z
      .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() }))
      .min(1)
      .optional(),
    expected: z
      .object({
        status: z.enum(["identified", "needs_more_info", "not_organism", "chat", "error", "degraded"]),
        category: category.optional(),
        names: z.array(z.string().min(1)).optional(),
        taxon: z.number().int().positive().optional(),
        requiredSkills: z.array(category).default([]),
        checks: z.array(z.enum(["taxonomy", "conservation", "wikipedia"])).default([]),
        contains: z.array(z.string()).default([]),
        forbidden: z.array(z.string()).default([]),
        error: z.string().optional(),
        unverified: z.boolean().optional(),
        spans: z.array(z.string()).default([]),
      })
      .strict(),
  })
  .strict()
  .refine((c) => c.offlineOnly || c.image || c.messages, "真实识别必须有图片");
export type EvalCase = z.infer<typeof EvalCase>;
export type Snapshot = Parameters<Experiment["onAnswer"]>[0] & { elapsedMs: number };
export type Trial = {
  output?: AgentIdentifyResponse | AgentChatResponse;
  error?: string;
  spans: TraceSpan[];
  snapshots: Snapshot[];
  published: number[];
  latency: number;
  pacingMs?: number;
  first?: number;
  visible?: number;
  requests: string[];
  modelCalls: number;
  promptHashes: string[];
  unexpected: string[];
};
export type Measurement = number | null;
export type Result = {
  id: string;
  image?: string;
  target?: string;
  actual?: string;
  suite: string;
  split: string;
  variant: Variant;
  repeat: number;
  mode: Mode;
  hash: string;
  trace: string;
  pass: boolean;
  failures: string[];
  metrics: Record<string, Measurement>;
  error?: string;
  answer: string;
};
export const round = (n: number) => Math.round(n * 10000) / 10000;
