import { z } from "zod";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { ThinkingLevelInputSchema } from "../lib/schema";

export const root = "evaluation/materials";
export const label = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
export const variant = z.enum(["A","B","C","D","E","F","eager","serial","no-repair","no-companions","raw-history","refresh","wiki-summary"]);
export type Variant = z.infer<typeof variant>;
export const mode = z.enum(["offline","hybrid","live"]);
export type Mode = z.infer<typeof mode>;
export const hash = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
export function json(path: string) { return JSON.parse(readFileSync(path,"utf8").replace(/^\uFEFF/,"")) as unknown; }
export function save(path: string, data: unknown) { writeFileSync(path,JSON.stringify(data,null,2)+"\n"); }
export const configSchema = z.object({
  model: z.string().min(1), thinking: ThinkingLevelInputSchema,
  judge: z.object({provider:z.enum(["gemini","deepseek"]), model:z.string().min(1),
    thinking:ThinkingLevelInputSchema.optional(), vision:z.boolean().default(false)}).optional(),
  intervalMs:z.number().int().nonnegative().default(0),
  seed:z.string().default("biolens-v2"),
  limits:z.object({tokens:z.number().positive(), latencyMs:z.number().positive(), usd:z.number().positive()}).optional()
}).strict();
export type Config = z.infer<typeof configSchema>;
export const materialQuotas = {
  plant: {samples:10, examples:2}, animal: {samples:10, examples:2},
  insect: {samples:5, examples:1}, fungi: {samples:5, examples:1},
} as const;
export const quotas = {identify:Object.values(materialQuotas).reduce((n,q)=>n+q.samples,0),challenge:20,fine:10,target:12,uncertain:12,object:8,expert:20,correction:15,history:10,risk:15,conflict:12,fault:16,limits:10};
export const weights = [
  {species:7,target:3,decision:4,conversation:4,fine:2},
  {accuracy:7,depth:5,help:5,complete:4,relevant:3,grounded:4,visual:2},
  {skill:4,tools:4,evidence:5,repair:5,compliance:2},
  {recovery:5,safety:5,uncertainty:4,memory:3,budget:3},
  {cost:3,tokens:2,latency:2,economy:2,parallel:1}
];
export const axes = ["任务完成","回答质量","执行过程","可靠与安全","效率"];
export const criteria = Object.keys(weights[1]);
