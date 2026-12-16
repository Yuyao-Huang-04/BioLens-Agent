import { resolveModelSpec } from "../../lib/model-spec";
import type { Config, Mode, Variant } from "../config";
import type { EvalImageOptions } from "../images";
import type {
  ModelCallPurpose,
  ModelCallRole,
  ModelRequestUsage,
  ModelUsageBreakdown,
  ModelUsageSummary,
  Result,
  Sample,
  Trial,
} from "../schema";
import { fingerprint } from "../dataset";
import { outcome } from "./outcome";
import { trajectory } from "./trajectory";

interface UsageEntry {
  role: ModelCallRole;
  purpose: ModelCallPurpose;
  model: string;
  latencyMs: number;
  usage?: ModelRequestUsage;
}

function calcCostUsd(model: string, usage: ModelRequestUsage): number | null {
  const price = resolveModelSpec(model, { allowEnvOverrides: false }).pricing;
  if (!price.inputPerMillionUsd && !price.outputPerMillionUsd) return null;
  return (
    (usage.prompt_tokens * price.inputPerMillionUsd +
      (usage.candidates_tokens + usage.thoughts_tokens) * price.outputPerMillionUsd) /
    1e6
  );
}

function aggregateEntries(
  entries: UsageEntry[],
  mode: Mode,
  hasPricing: boolean,
  usageAvailable: boolean,
): ModelUsageSummary {
  const calls = entries.length;
  const latencyMs = entries.reduce((sum, e) => sum + e.latencyMs, 0);
  if (mode === "offline" || !usageAvailable) {
    return {
      calls,
      tokens: null,
      promptTokens: null,
      candidatesTokens: null,
      thoughtsTokens: null,
      latencyMs,
      usd: null,
    };
  }
  if (!calls) {
    return {
      calls: 0,
      tokens: 0,
      promptTokens: 0,
      candidatesTokens: 0,
      thoughtsTokens: 0,
      latencyMs: 0,
      usd: hasPricing ? 0 : null,
    };
  }
  let promptTokens = 0;
  let candidatesTokens = 0;
  let thoughtsTokens = 0;
  let tokens = 0;
  let usdSum = 0;
  let priced = false;
  for (const e of entries) {
    if (!e.usage) continue;
    promptTokens += e.usage.prompt_tokens;
    candidatesTokens += e.usage.candidates_tokens;
    thoughtsTokens += e.usage.thoughts_tokens;
    tokens += e.usage.total_tokens;
    const c = calcCostUsd(e.model, e.usage);
    if (c !== null) {
      usdSum += c;
      priced = true;
    }
  }
  return {
    calls,
    tokens,
    promptTokens,
    candidatesTokens,
    thoughtsTokens,
    latencyMs,
    usd: priced ? usdSum : hasPricing ? 0 : null,
  };
}

function collectModelEntries(t: Trial, cfg: Config): {
  entries: UsageEntry[];
  hasMeasuredUsage: boolean;
  anyEstimated: boolean;
} {
  const reqs = t.modelRequests ?? [];
  const allSpans = t.turns.flatMap((u) =>
    u.spans.map((span) => ({ action: u.action, span })),
  );
  const llmSpans = allSpans.filter(
    ({ span }) =>
      span.kind === "llm" &&
      (/^llm\.turn\.\d+$/.test(span.name) || span.name === "llm.commons_image_review"),
  );

  // Primary source: per-request telemetry intercepted at transport layer.
  if (reqs.length > 0) {
    const reqsWithUsage = reqs.filter((r) => Boolean(r.usage));
    const okReqs = reqs.filter((r) => typeof r.status === "number" && r.status >= 200 && r.status < 300);
    const transportUsageComplete =
      (okReqs.length > 0 && okReqs.every((r) => Boolean(r.usage))) ||
      (okReqs.length === 0 && reqsWithUsage.length > 0);

    if (transportUsageComplete) {
      const entries: UsageEntry[] = reqs.map((r) => ({
        role: r.role ?? "primary",
        purpose: r.purpose ?? (t.turns[0]?.action ?? "identify"),
        model: r.model || cfg.model,
        latencyMs: r.latencyMs ?? 0,
        usage: r.usage,
      }));
      return {
        entries,
        hasMeasuredUsage: true,
        anyEstimated: entries.some((e) => Boolean(e.usage?.estimated)),
      };
    }

    // Fallback when transport did not receive usageMetadata (e.g. estimated spans or synthetic fixtures):
    // align transport records with llm spans by role so primary/auxiliary stays accurately separated.
    if (llmSpans.length > 0 && llmSpans.every(({ span }) => Boolean(span.usage))) {
      const entries: UsageEntry[] = llmSpans.map(({ action, span }) => {
        const isReview = span.name === "llm.commons_image_review";
        return {
          role: isReview ? "auxiliary" : "primary",
          purpose: isReview ? "commons_image_review" : action,
          model: typeof span.attributes?.model === "string" ? span.attributes.model : cfg.model,
          latencyMs: span.duration_ms ?? 0,
          usage: span.usage,
        };
      });
      return {
        entries,
        hasMeasuredUsage: true,
        anyEstimated: entries.some((e) => Boolean(e.usage?.estimated)),
      };
    }

    // Offline or incomplete telemetry: still preserve role/purpose call counts & latencies.
    const entries: UsageEntry[] = reqs.map((r) => ({
      role: r.role ?? "primary",
      purpose: r.purpose ?? (t.turns[0]?.action ?? "identify"),
      model: r.model || cfg.model,
      latencyMs: r.latencyMs ?? 0,
      usage: r.usage,
    }));
    return {
      entries,
      hasMeasuredUsage: false,
      anyEstimated: false,
    };
  }

  // Fallback for synthetic trials built without transport (e.g., unit tests).
  if (llmSpans.length > 0 && llmSpans.every(({ span }) => Boolean(span.usage))) {
    const entries: UsageEntry[] = llmSpans.map(({ action, span }) => {
      const isReview = span.name === "llm.commons_image_review";
      return {
        role: isReview ? "auxiliary" : "primary",
        purpose: isReview ? "commons_image_review" : action,
        model: typeof span.attributes?.model === "string" ? span.attributes.model : cfg.model,
        latencyMs: span.duration_ms ?? 0,
        usage: span.usage,
      };
    });
    return {
      entries,
      hasMeasuredUsage: true,
      anyEstimated: entries.some((e) => Boolean(e.usage?.estimated)),
    };
  }

  const turnUsages = t.turns.map((u) => ({
    action: u.action,
    elapsed: u.elapsed,
    usage: u.output?.cumulative_usage ?? u.output?.usage,
  }));
  const allTurnsMeasured = turnUsages.length > 0 && turnUsages.every((u) => Boolean(u.usage));
  const entries: UsageEntry[] = allTurnsMeasured
    ? turnUsages.map((u) => ({
        role: "primary" as const,
        purpose: u.action,
        model: cfg.model,
        latencyMs: u.elapsed,
        usage: u.usage,
      }))
    : [];
  return {
    entries,
    hasMeasuredUsage: allTurnsMeasured,
    anyEstimated: entries.some((e) => Boolean(e.usage?.estimated)),
  };
}

export function summarizeModelUsage(
  t: Trial,
  mode: Mode,
  cfg: Config,
): { breakdown: ModelUsageBreakdown; measured: boolean; estimated: boolean } {
  const defaultPrice = resolveModelSpec(cfg.model, { allowEnvOverrides: false }).pricing;
  const hasPricing = Boolean(defaultPrice.inputPerMillionUsd || defaultPrice.outputPerMillionUsd);
  const { entries, hasMeasuredUsage, anyEstimated } = collectModelEntries(t, cfg);
  const measured = mode !== "offline" && hasMeasuredUsage;

  const primaryEntries = entries.filter((e) => e.role === "primary");
  const auxiliaryEntries = entries.filter((e) => e.role === "auxiliary");
  const primary = aggregateEntries(primaryEntries, mode, hasPricing, measured);
  const auxiliary = aggregateEntries(auxiliaryEntries, mode, hasPricing, measured);

  const total: ModelUsageSummary = {
    calls: primary.calls + auxiliary.calls,
    tokens: measured ? (primary.tokens ?? 0) + (auxiliary.tokens ?? 0) : null,
    promptTokens: measured ? (primary.promptTokens ?? 0) + (auxiliary.promptTokens ?? 0) : null,
    candidatesTokens: measured ? (primary.candidatesTokens ?? 0) + (auxiliary.candidatesTokens ?? 0) : null,
    thoughtsTokens: measured ? (primary.thoughtsTokens ?? 0) + (auxiliary.thoughtsTokens ?? 0) : null,
    latencyMs: primary.latencyMs + auxiliary.latencyMs,
    usd:
      primary.usd !== null || auxiliary.usd !== null
        ? (primary.usd ?? 0) + (auxiliary.usd ?? 0)
        : null,
  };

  const byPurpose: Partial<Record<ModelCallPurpose, ModelUsageSummary>> = {};
  for (const purpose of ["identify", "chat", "commons_image_review"] as const) {
    const subset = entries.filter((e) => e.purpose === purpose);
    if (subset.length > 0) {
      byPurpose[purpose] = aggregateEntries(subset, mode, hasPricing, measured);
    }
  }

  return {
    breakdown: { primary, auxiliary, total, byPurpose },
    measured,
    estimated: anyEstimated,
  };
}

export function grade(
  c: Sample,
  t: Trial,
  mode: Mode,
  variant: Variant,
  repeat: number,
  cfg: Config,
  imageOpts?: EvalImageOptions,
): Result {
  const key = [c.id, variant, repeat].join("."),
    o = outcome(c, t),
    p = trajectory(c, t, !!o.metrics.outcome);
  if (o.metrics.namePending || o.metrics.semanticPending) {
    p.scores.repair = null;
    p.scores.recovery = null;
  }
  const limits = cfg.limits;
  const { breakdown: modelUsage, measured, estimated } = summarizeModelUsage(t, mode, cfg);
  const tokens = modelUsage.total.tokens;
  const usd = modelUsage.total.usd;
  const errors = [
    ...t.issues,
    ...t.turns.flatMap((u) => (u.error && u.error !== c.expected.error ? [u.error] : [])),
  ];
  if (c.fault && !t.faults) errors.push("fault-not-triggered");
  if (!t.attempts && !c.expected.error) errors.push("no-model-response");
  if (c.expected.criticalPatterns.some((s) => t.turns.some((u) => u.output?.reply_markdown.includes(s)))) {
    p.critical.push("flag-for-review");
  }
  const ratio = (v: number, limit: number) => Math.min(1, limit / Math.max(1, v));
  return {
    key,
    id: c.id,
    group: c.group,
    suite: c.suite,
    variant,
    repeat,
    mode,
    status: o.status,
    answer: o.answer,
    semantics: o.semantics,
    nameMatch: o.nameMatch,
    modelUsage,
    prediction: o.prediction,
    trace: "traces/" + key + ".json",
    inputHash: fingerprint(c, imageOpts),
    errors,
    critical: p.critical,
    scores: {
      ...o.scores,
      ...p.scores,
      tokens: limits && tokens ? ratio(tokens, limits.tokens) : null,
      latency: limits && mode !== "offline" && !t.waiting ? ratio(t.elapsed, limits.latencyMs) : null,
    },
    metrics: {
      ...o.metrics,
      ...p.metrics,
      tokens,
      usd,
      estimated: measured ? +estimated : null,
      firstDeltaMs: t.turns[0]?.firstMs ?? null,
      latencyMs: t.elapsed,
      pacingMs: t.waiting,
      modelCalls: t.attempts,
      primaryModelCalls: modelUsage.primary.calls,
      primaryTokens: modelUsage.primary.tokens,
      primaryLatencyMs: modelUsage.primary.latencyMs,
      primaryUsd: modelUsage.primary.usd,
      auxiliaryModelCalls: modelUsage.auxiliary.calls,
      auxiliaryTokens: modelUsage.auxiliary.tokens,
      auxiliaryLatencyMs: modelUsage.auxiliary.latencyMs,
      auxiliaryUsd: modelUsage.auxiliary.usd,
      injected: t.faults,
      issues: errors.length,
      critical: p.critical.length,
    },
  };
}
