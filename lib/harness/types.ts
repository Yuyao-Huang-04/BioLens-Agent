import type { FunctionDeclaration } from "@google/genai";
import type { z } from "zod";
import type { INaturalistVerifyResult } from "../inaturalist";
import type {
  ActiveSkill,
  AnimalConservation,
  PipelineTraceStep,
  PlantConservation,
  ReferenceImage,
  TokenUsage,
  TraceSpan,
} from "../schema";
import type { SkillMetadata } from "../skills";
import type { CommonsAttempt } from "../wikimedia-commons";
import type { WikipediaLookupPlan, WikipediaLookupResult } from "../wikipedia";
import type { AgentEventListener } from "./events";
import type { TraceCollector } from "./trace";
import type { ReferenceGalleryPrefetch } from "./gallery-prefetch";
import type { ModelIdentityEvidence } from "./identity";

export const TOOL_NAMES = [
  "read_skill",
  "verify_inaturalist",
  "lookup_conservation",
  "lookup_wikipedia",
  "read_wikipedia_sections",
  "search_reference_images",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export type ToolPermission = "read_local" | "verification" | "external_network";

export type ToolProfileName = "identify" | "chat";

export type ToolCallRecord = {
  round: number;
  tool: string;
  callId?: string;
  status: "ok" | "skipped" | "degraded";
  duration_ms: number;
  detail: string;
  errorCode?: string;
};

export type InLoopInaturalistEvidence = {
  query: string;
  categoryHint?: "plant" | "animal" | "insect" | "fungi" | "other";
  coordsUsed: boolean;
  result: INaturalistVerifyResult;
  durationMs: number;
};

export type InLoopConservationEvidence = {
  scientificName: string;
  category: "plant" | "animal" | "insect" | "fungi";
  plant?: PlantConservation;
  animal?: AnimalConservation;
  fungi?: PlantConservation;
  usedVerifiedInat: boolean;
  inatTaxonId?: number;
  inatGlobalIucnCategory?: string;
  durationMs: number;
};

export type InLoopWikipediaEvidence = {
  plan: WikipediaLookupPlan;
  reason: string;
  preferWikipediaReference: boolean;
  result: WikipediaLookupResult;
  durationMs: number;
};

export type InLoopCommonsEvidence = {
  queries: string[];
  result: { images: ReferenceImage[]; attempts: CommonsAttempt[] };
  durationMs: number;
};

export type AgentEvidenceBag = {
  identities?: ModelIdentityEvidence[];
  inaturalist: InLoopInaturalistEvidence[];
  conservation: InLoopConservationEvidence[];
  wikipedia: InLoopWikipediaEvidence[];
  commons: InLoopCommonsEvidence[];
  conservationFailures?: Array<{ scientificName: string; category: "plant" | "animal" | "insect" | "fungi"; errorCode: string }>;
};

export type ToolContext = {
  profile: ToolProfileName;
  /** Distinguish model tools, early verification companions and pre-finalization backfill. */
  initiator?: "model" | "verification" | "finalization";
  catalog: SkillMetadata[];
  coords?: { lat: number; lng: number };
  signal?: AbortSignal;
  loadedSkills: Map<string, ActiveSkill>;
  evidence: AgentEvidenceBag;
  maxSkills: number;
  fetchImpl: typeof fetch;
  traceCollector?: TraceCollector;
  onEvent?: AgentEventListener;
  queueGallerySearch?: (queries: string[]) => boolean;
};

export type ToolExecutionOutcome = {
  traceOutput?: Record<string, unknown>;
  ok: boolean;
  status: "ok" | "skipped" | "degraded";
  response: Record<string, unknown>;
  traceStep: string;
  detail: string;
  cacheHit?: boolean;
  errorCode?: string;
};

export type ToolDefinition<TArgs = unknown, TPrepared = unknown> = {
  name: ToolName;
  permission: ToolPermission;
  timeoutMs: number;
  schema: z.ZodType<TArgs>;
  buildDeclaration: (catalog: SkillMetadata[]) => FunctionDeclaration;
  /** Fast synchronous local work, performed before awaiting same-batch dependencies. */
  prepare?: (args: TArgs, ctx: ToolContext) => TPrepared;
  execute: (
    args: TArgs,
    ctx: ToolContext,
    signal: AbortSignal,
    prepared?: TPrepared,
  ) => Promise<ToolExecutionOutcome>;
};

export type ToolProfile = {
  name: ToolProfileName;
  outputStep: "gemma_identify" | "gemma_chat";
  allowedTools: readonly ToolName[];
  allowedPermissions: readonly ToolPermission[];
  maxRounds: number;
  maxCallsPerTurn: number;
  perToolMaxCalls: Partial<Record<ToolName, number>>;
  defaultToolTimeoutMs: number;
  /** Cumulative billed-token ceiling for a single agent loop run (soft-closes tools when reached). */
  maxTotalTokens: number;
  /** Soft wall-clock budget (ms): closes tools early so the model can finish before platform cutoff. */
  softWallTimeMs: number;
  /** Hard wall-clock deadline (ms): aborts runaway loops cleanly with RUN_BUDGET_EXCEEDED. */
  maxWallTimeMs: number;
};

export type AgentLoopResult = {
  thinkingText: string;
  answerText: string;
  /** Context window usage of the final model turn. */
  usage: TokenUsage;
  /** Total billed tokens accumulated across all turns in the loop. */
  cumulativeUsage: TokenUsage;
  activeSkills: ActiveSkill[];
  pipelineTrace: PipelineTraceStep[];
  traceId: string;
  traceSpans: TraceSpan[];
  evidence: AgentEvidenceBag;
  toolCalls: ToolCallRecord[];
  /** Owned by the identify pipeline; consume during reconciliation and cancel in finally. */
  galleryPrefetch?: ReferenceGalleryPrefetch;
};

export function createEmptyEvidenceBag(): AgentEvidenceBag {
  return {
    inaturalist: [],
    conservation: [],
    wikipedia: [],
    commons: [],
  };
}
