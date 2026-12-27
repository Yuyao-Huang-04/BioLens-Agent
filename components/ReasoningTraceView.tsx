"use client";

import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Download,
  Loader2,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import { useMemo, useState } from "react";
import { formatTokenCount } from "@/lib/context-window";
import type { LiveAgentStreamState } from "@/lib/harness/events";
import { buildTraceReplayBundle } from "@/lib/harness/trace";
import type {
  ActiveSkill,
  PipelineTraceStep,
  TokenUsage,
  TraceSpan,
  TraceSpanKind,
} from "@/lib/schema";

export const DEFAULT_MODEL_NAME = "gemma-4-31b-it";

const KIND_STYLES: Record<
  TraceSpanKind,
  { label: string; pill: string; bar: string }
> = {
  agent: {
    label: "AGENT",
    pill: "bg-mint text-pine",
    bar: "bg-pine",
  },
  llm: {
    label: "LLM",
    pill: "bg-ocean-soft text-ocean",
    bar: "bg-ocean",
  },
  tool: {
    label: "TOOL",
    pill: "bg-mint text-pine",
    bar: "bg-pine",
  },
  verifier: {
    label: "VERIFY",
    pill: "bg-caution-soft text-caution",
    bar: "bg-caution",
  },
  repair: {
    label: "REPAIR",
    pill: "bg-violet-soft text-violet-ink",
    bar: "bg-violet-ink",
  },
  guardrail: {
    label: "GUARD",
    pill: "bg-danger-soft text-danger",
    bar: "bg-danger",
  },
};

export function ActiveSkillsList({
  skills,
  compact = false,
}: {
  skills?: ActiveSkill[];
  compact?: boolean;
}) {
  if (!skills || skills.length === 0) return null;

  return (
    <div>
      <div
        className={`${
          compact ? "mb-1.5 text-[11px]" : "mb-2 text-xs"
        } font-medium text-caption`}
      >
        按需激活的领域 Skill
      </div>
      <div className="flex flex-wrap gap-1.5">
        {skills.map((skill) => (
          <span
            key={skill.id}
            className={`inline-flex items-center rounded-full bg-mint font-medium text-pine ${
              compact
                ? "gap-1 px-2.5 py-0.5 text-[11px]"
                : "gap-1.5 px-3 py-1 text-xs"
            }`}
          >
            <span>{skill.title}</span>
            <span className="font-mono text-[10px] opacity-70">{skill.id}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

export function TokenUsageStrip({
  usage,
  cumulativeUsage,
  compact = false,
}: {
  usage?: TokenUsage;
  cumulativeUsage?: TokenUsage;
  compact?: boolean;
}) {
  if (!usage || usage.total_tokens <= 0) return null;

  const items: Array<{ label: string; value: number }> = [
    { label: "输入", value: usage.prompt_tokens },
    ...(usage.thoughts_tokens > 0
      ? [{ label: "思考", value: usage.thoughts_tokens }]
      : []),
    { label: "输出", value: usage.candidates_tokens },
    { label: "合计", value: usage.total_tokens },
  ];

  const showCumulative =
    Boolean(cumulativeUsage) &&
    cumulativeUsage!.total_tokens > usage.total_tokens;

  return (
    <div
      aria-label="本次识别 Token 用量"
      className={`rounded-2xl border border-rule bg-canvas ${
        compact ? "px-3.5 py-2.5" : "px-4 py-3"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className={`${
            compact ? "text-[11px]" : "text-xs"
          } font-medium text-secondary`}
        >
          模型 Token 用量
        </span>
        <span className="rounded-full bg-surface px-2 py-0.5 font-mono text-[10px] text-caption">
          {usage.estimated ? "估算" : "API 实测"}
        </span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11px] text-secondary">
        {items.map((item) => (
          <span key={item.label} className="inline-flex items-baseline gap-1">
            <span>{item.label}</span>
            <span className="font-mono font-medium text-ink tabular-nums">
              {item.value.toLocaleString("en-US")}
            </span>
          </span>
        ))}
      </div>
      {showCumulative && cumulativeUsage && (
        <div className="mt-1.5 flex items-center justify-between border-t border-rule pt-1.5 text-[10.5px] text-caption">
          <span>多轮闭环累计消耗</span>
          <span className="font-mono font-medium text-pine tabular-nums">
            {cumulativeUsage.total_tokens.toLocaleString("en-US")} tok
          </span>
        </div>
      )}
    </div>
  );
}

function formatStepUsageTitle(usage: TokenUsage): string {
  const parts = [`输入 ${usage.prompt_tokens.toLocaleString("en-US")}`];
  if (usage.thoughts_tokens > 0) {
    parts.push(`思考 ${usage.thoughts_tokens.toLocaleString("en-US")}`);
  }
  parts.push(`输出 ${usage.candidates_tokens.toLocaleString("en-US")}`);
  parts.push(`合计 ${usage.total_tokens.toLocaleString("en-US")} tokens`);
  return parts.join(" · ");
}

function computeSpanDepths(spans: TraceSpan[]): Map<string, number> {
  const parentById = new Map<string, string | undefined>();
  for (const span of spans) {
    parentById.set(span.span_id, span.parent_span_id);
  }
  const cache = new Map<string, number>();
  const getDepth = (spanId: string, seen = new Set<string>()): number => {
    if (cache.has(spanId)) return cache.get(spanId)!;
    if (seen.has(spanId)) return 0;
    seen.add(spanId);
    const parentId = parentById.get(spanId);
    if (!parentId || !parentById.has(parentId)) {
      cache.set(spanId, 0);
      return 0;
    }
    const depth = Math.min(3, getDepth(parentId, seen) + 1);
    cache.set(spanId, depth);
    return depth;
  };
  for (const span of spans) {
    getDepth(span.span_id);
  }
  return cache;
}

function formatJsonPreview(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function AgentTraceInspector({
  spans,
  trace,
  traceId,
  modelName = DEFAULT_MODEL_NAME,
  activeSkills,
  usage,
  cumulativeUsage,
  compact = false,
  heading = "Agent Execution Waterfall",
  hideHeading = false,
}: {
  spans: TraceSpan[];
  trace: PipelineTraceStep[];
  traceId?: string;
  modelName?: string;
  activeSkills?: ActiveSkill[];
  usage?: TokenUsage;
  cumulativeUsage?: TokenUsage;
  compact?: boolean;
  heading?: string;
  hideHeading?: boolean;
}) {
  const [viewMode, setViewMode] = useState<"waterfall" | "steps">("waterfall");
  const [expandedSpanIds, setExpandedSpanIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState(false);

  const resolvedTraceId = traceId ?? spans[0]?.trace_id ?? "trace";
  const depths = useMemo(() => computeSpanDepths(spans), [spans]);
  const totalWallMs = useMemo(() => {
    let maxEnd = 1;
    for (const span of spans) {
      maxEnd = Math.max(maxEnd, span.start_offset_ms + span.duration_ms);
    }
    return maxEnd;
  }, [spans]);

  const stepUsageByName = useMemo(() => {
    const map = new Map<string, TokenUsage>();
    for (const step of trace) {
      if (step.usage && step.usage.total_tokens > 0) {
        map.set(step.step, step.usage);
      }
    }
    return map;
  }, [trace]);

  const cacheHitCount = useMemo(
    () => spans.filter((span) => span.cache_hit === true).length,
    [spans],
  );

  const handleExportTraceJson = () => {
    const bundle = buildTraceReplayBundle({
      traceId: resolvedTraceId,
      model: modelName,
      spans,
      pipelineTrace: trace,
      activeSkills,
      usage,
      cumulativeUsage,
    });
    const blob = new Blob([JSON.stringify(bundle, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `biolens-trace-${resolvedTraceId}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleCopyTraceId = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(resolvedTraceId).then(() => {
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1500);
    });
  };

  return (
    <div aria-label="Agent Execution Trace Inspector">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        {!hideHeading ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={`${
                compact ? "text-[11px]" : "text-xs"
              } font-medium text-secondary`}
            >
              {heading}
            </span>
            <button
              type="button"
              onClick={handleCopyTraceId}
              title={`点击复制 Trace ID：${resolvedTraceId}`}
              className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] text-secondary transition hover:bg-mint hover:text-pine"
            >
              <span>{resolvedTraceId}</span>
              {copiedId ? (
                <Check className="h-2.5 w-2.5 text-pine" />
              ) : (
                <Copy className="h-2.5 w-2.5 opacity-60" />
              )}
            </button>
          </div>
        ) : (
          <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] text-secondary">
            {resolvedTraceId} · {spans.length} spans
          </span>
        )}

        <div className="flex items-center gap-1.5">
          {cacheHitCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-mint px-2 py-0.5 font-mono text-[9.5px] font-medium text-pine">
              <Database className="h-2.5 w-2.5" />
              <span>{cacheHitCount} cache</span>
            </span>
          )}
          <div className="inline-flex rounded-full bg-muted p-0.5 text-[10px]">
            <button
              type="button"
              onClick={() => setViewMode("waterfall")}
              className={`rounded-full px-2 py-0.5 font-medium transition ${
                viewMode === "waterfall"
                  ? "bg-surface text-pine shadow-2xs"
                  : "text-secondary hover:text-ink"
              }`}
            >
              瀑布图
            </button>
            <button
              type="button"
              onClick={() => setViewMode("steps")}
              className={`rounded-full px-2 py-0.5 font-medium transition ${
                viewMode === "steps"
                  ? "bg-surface text-pine shadow-2xs"
                  : "text-secondary hover:text-ink"
              }`}
            >
              步骤
            </button>
          </div>
          <button
            type="button"
            onClick={handleExportTraceJson}
            title="导出 OpenTelemetry 风格 Trace JSON（可用于离线 Replay / Eval）"
            aria-label="导出 Trace JSON"
            className="inline-flex items-center gap-1 rounded-full border border-edge bg-surface px-2 py-0.5 text-[10px] font-medium text-secondary transition hover:border-pine/40 hover:bg-mint hover:text-pine"
          >
            <Download className="h-2.5 w-2.5" />
            <span>Replay JSON</span>
          </button>
        </div>
      </div>

      {viewMode === "steps" ? (
        <LegacyPipelineSteps trace={trace} compact={compact} />
      ) : (
        <div
          className={`divide-y divide-rule rounded-2xl border border-rule bg-canvas ${
            compact ? "px-2.5" : "px-3.5"
          }`}
        >
          {spans.map((span) => {
            const depth = depths.get(span.span_id) ?? 0;
            const expanded = Boolean(expandedSpanIds[span.span_id]);
            const kindStyle = KIND_STYLES[span.kind] ?? KIND_STYLES.tool;
            const leftPct = Math.min(
              96,
              Math.max(0, (span.start_offset_ms / totalWallMs) * 100),
            );
            const widthPct = Math.min(
              100 - leftPct,
              Math.max(2.5, (span.duration_ms / totalWallMs) * 100),
            );
            const spanUsage =
              span.usage ??
              stepUsageByName.get(span.name.replace(/^(?:agent|tool|llm|verifier|repair)\./, ""));
            const hasIo = span.input !== undefined || span.output !== undefined;

            return (
              <div key={span.span_id} className={compact ? "py-2" : "py-2.5"}>
                <button
                  type="button"
                  onClick={() =>
                    setExpandedSpanIds((prev) => ({
                      ...prev,
                      [span.span_id]: !prev[span.span_id],
                    }))
                  }
                  aria-expanded={expanded}
                  className="group w-full text-left"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div
                      className="flex min-w-0 items-center gap-1.5"
                      style={{ paddingLeft: `${depth * 10}px` }}
                    >
                      {expanded ? (
                        <ChevronDown className="h-3 w-3 shrink-0 text-caption" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0 text-caption" />
                      )}
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          span.status === "ok"
                            ? "bg-pine"
                            : span.status === "degraded"
                              ? "bg-caution"
                              : span.status === "error"
                                ? "bg-danger"
                                : "bg-frame"
                        }`}
                      />
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wide ${kindStyle.pill}`}
                      >
                        {kindStyle.label}
                      </span>
                      <span className="truncate font-mono text-[11px] font-medium text-ink group-hover:text-pine">
                        {span.name}
                      </span>
                      {span.cache_hit && (
                        <span className="shrink-0 rounded bg-mint px-1 py-0.2 font-mono text-[9px] font-medium text-pine">
                          CACHE
                        </span>
                      )}
                      {span.error_code && (
                        <span className="shrink-0 rounded bg-danger-soft px-1 py-0.2 font-mono text-[9px] font-medium text-danger">
                          {span.error_code}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
                      {spanUsage && spanUsage.total_tokens > 0 && (
                        <span
                          title={formatStepUsageTitle(spanUsage)}
                          className="rounded-full bg-mint px-1.5 py-0.5 text-[9.5px] font-medium text-pine"
                        >
                          {formatTokenCount(spanUsage.total_tokens)} tok
                        </span>
                      )}
                      <span className="text-[10.5px] text-caption">
                        {span.duration_ms}ms
                      </span>
                    </div>
                  </div>

                  {/* Proportional Waterfall Timeline Track */}
                  <div className="mt-1.5 flex items-center gap-2">
                    <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-line">
                      <div
                        className={`absolute top-0 bottom-0 rounded-full ${
                          span.status === "degraded"
                            ? "bg-caution"
                            : span.status === "error"
                              ? "bg-danger"
                              : span.status === "skipped"
                                ? "bg-frame"
                                : kindStyle.bar
                        }`}
                        style={{
                          left: `${leftPct}%`,
                          width: `${widthPct}%`,
                        }}
                      />
                    </div>
                    <span className="w-12 shrink-0 text-right font-mono text-[9.5px] text-caption tabular-nums">
                      +{span.start_offset_ms}ms
                    </span>
                  </div>
                </button>

                {expanded && (
                  <div className="mt-2 space-y-2 rounded-xl border border-line bg-surface p-2.5 text-[11px]">
                    <p className="leading-relaxed break-words text-body">
                      {span.detail}
                    </p>
                    <div className="flex flex-wrap gap-x-3 gap-y-1 border-t border-muted pt-1.5 font-mono text-[10px] text-caption">
                      <span>span: {span.span_id}</span>
                      {span.parent_span_id && (
                        <span>parent: {span.parent_span_id}</span>
                      )}
                      {typeof span.round === "number" && (
                        <span>round: {span.round}</span>
                      )}
                      <span>status: {span.status}</span>
                    </div>

                    {hasIo && (
                      <div className="grid gap-2 pt-1 sm:grid-cols-2">
                        {span.input !== undefined && (
                          <div className="min-w-0 rounded-lg border border-rule bg-canvas p-2">
                            <div className="mb-1 font-mono text-[9.5px] font-semibold uppercase tracking-wide text-caption">
                              Input
                            </div>
                            <pre className="subtle-scroll max-h-40 overflow-auto font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-all text-body">
                              {formatJsonPreview(span.input)}
                            </pre>
                          </div>
                        )}
                        {span.output !== undefined && (
                          <div className="min-w-0 rounded-lg border border-rule bg-canvas p-2">
                            <div className="mb-1 font-mono text-[9.5px] font-semibold uppercase tracking-wide text-caption">
                              Output
                            </div>
                            <pre className="subtle-scroll max-h-40 overflow-auto font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-all text-body">
                              {formatJsonPreview(span.output)}
                            </pre>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function LegacyPipelineSteps({
  trace,
  compact = false,
}: {
  trace: PipelineTraceStep[];
  compact?: boolean;
}) {
  return (
    <div
      className={`divide-y divide-rule rounded-2xl border border-rule bg-canvas ${
        compact ? "px-3" : "px-4"
      }`}
    >
      {trace.map((step, idx) => (
        <div
          key={`${step.step}-${idx}`}
          className={`flex items-start justify-between gap-2.5 ${
            compact ? "py-2 text-[11px]" : "py-3 text-xs"
          }`}
        >
          <div className="flex min-w-0 items-start gap-2">
            <span
              className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                step.status === "ok"
                  ? "bg-pine"
                  : step.status === "degraded"
                    ? "bg-caution"
                    : "bg-frame"
              }`}
            />
            <div className="min-w-0">
              <div className="font-mono font-medium text-ink">
                {step.step}
              </div>
              <div className="mt-0.5 break-words text-secondary">
                {step.detail}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-0.5 font-mono tabular-nums">
            <span
              className={`${
                compact ? "text-[10.5px]" : "text-[11px]"
              } text-caption`}
            >
              {step.duration_ms}ms
            </span>
            {step.usage && step.usage.total_tokens > 0 && (
              <span
                title={formatStepUsageTitle(step.usage)}
                className="rounded-full bg-mint px-1.5 py-0.5 text-[9.5px] font-medium text-pine"
              >
                {formatTokenCount(step.usage.total_tokens)} tok
              </span>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

export function PipelineTraceList({
  trace,
  spans,
  traceId,
  modelName = DEFAULT_MODEL_NAME,
  activeSkills,
  usage,
  cumulativeUsage,
  compact = false,
  heading = "Agent Execution Waterfall",
  hideHeading = false,
}: {
  trace: PipelineTraceStep[];
  spans?: TraceSpan[];
  traceId?: string;
  modelName?: string;
  activeSkills?: ActiveSkill[];
  usage?: TokenUsage;
  cumulativeUsage?: TokenUsage;
  compact?: boolean;
  heading?: string;
  hideHeading?: boolean;
}) {
  if (spans && spans.length > 0) {
    return (
      <AgentTraceInspector
        spans={spans}
        trace={trace}
        traceId={traceId}
        modelName={modelName}
        activeSkills={activeSkills}
        usage={usage}
        cumulativeUsage={cumulativeUsage}
        compact={compact}
        heading={heading}
        hideHeading={hideHeading}
      />
    );
  }

  if (trace.length === 0) return null;

  return (
    <div>
      {!hideHeading && (
        <div
          className={`${
            compact ? "mb-2 text-[11px]" : "mb-2.5 text-xs"
          } font-medium text-caption`}
        >
          {heading}
        </div>
      )}
      <LegacyPipelineSteps trace={trace} compact={compact} />
    </div>
  );
}

/**
 * Live SSE execution feed rendered during Identify and Expert Chat turns.
 */
export function LiveAgentActivityPanel({
  stream,
  compact = false,
}: {
  stream: LiveAgentStreamState;
  compact?: boolean;
}) {
  return (
    <div className="space-y-2.5" aria-label="实时 Agent 执行流">
      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-secondary">
        {stream.traceId && (
          <span className="rounded-full bg-mint px-2 py-0.5 font-medium text-pine">
            {stream.traceId}
          </span>
        )}
        {stream.activeRound > 0 && (
          <span className="rounded-full bg-muted px-2 py-0.5">
            Round {stream.activeRound}
          </span>
        )}
        {stream.profile && (
          <span className="rounded-full bg-muted px-2 py-0.5">
            profile:{stream.profile}
          </span>
        )}
      </div>

      {stream.timeline.length > 0 && (
        <div className="space-y-1.5">
          {stream.timeline.map((item) => {
            const isRunning = item.status === "running";
            return (
              <div
                key={item.id}
                className={`flex items-start justify-between gap-2 rounded-xl border ${
                  compact ? "px-2.5 py-1.5 text-[11px]" : "px-3 py-2 text-xs"
                } ${
                  isRunning
                    ? "border-pine/30 bg-mint/70 text-pine"
                    : item.status === "degraded" || item.status === "error"
                      ? "border-caution-line bg-caution-soft text-caution"
                      : "border-rule bg-canvas text-body"
                }`}
              >
                <div className="flex min-w-0 items-start gap-2">
                  {isRunning ? (
                    <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-pine" />
                  ) : item.kind === "verifier" || item.kind === "repair" ? (
                    <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-caution" />
                  ) : (
                    <Wrench className="mt-0.5 h-3.5 w-3.5 shrink-0 text-pine" />
                  )}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5 font-mono font-medium">
                      <span>{item.title}</span>
                      {item.cacheHit && (
                        <span className="rounded bg-surface/80 px-1 py-0.2 text-[9px] text-pine">
                          CACHE
                        </span>
                      )}
                      {item.errorCode && (
                        <span className="rounded bg-danger-soft px-1 py-0.2 text-[9px] text-danger">
                          {item.errorCode}
                        </span>
                      )}
                    </div>
                    {item.detail && (
                      <div className="mt-0.5 line-clamp-2 text-[10.5px] opacity-80">
                        {item.detail}
                      </div>
                    )}
                  </div>
                </div>
                {typeof item.durationMs === "number" && (
                  <span className="shrink-0 font-mono text-[10px] opacity-70 tabular-nums">
                    {item.durationMs}ms
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {stream.thoughtText.trim() && (
        <div className="rounded-xl border border-rule bg-canvas px-3 py-2">
          <div className="mb-1 font-mono text-[10px] font-medium text-caption">
            实时推理流 (thought_delta)
          </div>
          <p className="subtle-scroll max-h-24 overflow-y-auto text-[11px] leading-relaxed whitespace-pre-wrap text-secondary">
            {stream.thoughtText}
          </p>
        </div>
      )}
    </div>
  );
}
