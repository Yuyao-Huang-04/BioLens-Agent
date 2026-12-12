import type {
  ActiveSkill,
  PipelineTraceStep,
  TokenUsage,
  TraceSpan,
  TraceSpanKind,
} from "../schema";

function generateHexId(bytes: number): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "").slice(0, bytes * 2);
  }
  let out = "";
  for (let i = 0; i < bytes * 2; i += 1) {
    out += Math.floor(Math.random() * 16).toString(16);
  }
  return out;
}

export function createTraceId(): string {
  return `tr_${generateHexId(8)}`;
}

export function createSpanId(): string {
  return `sp_${generateHexId(4)}`;
}

const MAX_STRING_LEN = 640;
const MAX_ARRAY_ITEMS = 20;
const MAX_OBJECT_KEYS = 24;
const MAX_DEPTH = 5;

/**
 * Sanitize arbitrary tool inputs/outputs before embedding into OpenTelemetry-style spans:
 * strips large base64 payloads, truncates oversized text (e.g. full SKILL.md bodies),
 * and caps recursion depth so exported Replay Trace JSON stays lightweight and readable.
 */
export function sanitizeTraceValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean" || typeof value === "number") {
    return Number.isFinite(value as number) || typeof value === "boolean"
      ? value
      : String(value);
  }
  if (typeof value === "string") {
    if (
      /^data:image\/[a-z0-9.+-]+;base64,/i.test(value) ||
      (value.length > 512 && /^[A-Za-z0-9+/=\s]+$/.test(value))
    ) {
      return `[base64 omitted (${value.length} chars)]`;
    }
    if (value.length > MAX_STRING_LEN) {
      return `${value.slice(0, MAX_STRING_LEN)}… [truncated, ${value.length} chars total]`;
    }
    return value;
  }
  if (depth >= MAX_DEPTH) {
    return Array.isArray(value) ? `[Array(${value.length})]` : "[Object]";
  }
  if (Array.isArray(value)) {
    const sliced = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => sanitizeTraceValue(item, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) {
      sliced.push(`… (+${value.length - MAX_ARRAY_ITEMS} more items)`);
    }
    return sliced;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries.slice(0, MAX_OBJECT_KEYS)) {
      if (v === undefined) continue;
      if (k === "instructions" && typeof v === "string" && v.length > 240) {
        out[k] = `${v.slice(0, 240)}… [Skill instructions, ${v.length} chars]`;
      } else {
        out[k] = sanitizeTraceValue(v, depth + 1);
      }
    }
    if (entries.length > MAX_OBJECT_KEYS) {
      out.__truncated_keys = entries.length - MAX_OBJECT_KEYS;
    }
    return out;
  }
  return String(value);
}

export type SpanStartOptions = {
  name: string;
  kind: TraceSpanKind;
  parentSpanId?: string;
  round?: number;
  input?: unknown;
  attributes?: Record<string, string | number | boolean>;
};

export type SpanFinishOptions = {
  status: TraceSpan["status"];
  detail: string;
  output?: unknown;
  usage?: TokenUsage;
  cacheHit?: boolean;
  errorCode?: string;
  attributes?: Record<string, string | number | boolean>;
};

export type ActiveSpanHandle = {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly startedAt: string;
  readonly startOffsetMs: number;
  end: (options: SpanFinishOptions) => TraceSpan;
};

export class TraceCollector {
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly startedAt: string;
  readonly startEpochMs: number;
  private readonly rootName: string;
  private readonly rootAttributes: Record<string, string | number | boolean>;
  private readonly childSpans: TraceSpan[] = [];
  private rootSpan: TraceSpan | null = null;
  private readonly onSpanEnd?: (span: TraceSpan) => void;

  constructor(options: {
    name: string;
    traceId?: string;
    attributes?: Record<string, string | number | boolean>;
    onSpanEnd?: (span: TraceSpan) => void;
  }) {
    this.traceId = options.traceId ?? createTraceId();
    this.rootSpanId = createSpanId();
    this.startEpochMs = Date.now();
    this.startedAt = new Date(this.startEpochMs).toISOString();
    this.rootName = options.name;
    this.rootAttributes = { ...(options.attributes ?? {}) };
    this.onSpanEnd = options.onSpanEnd;
  }

  nowOffsetMs(): number {
    return Math.max(0, Date.now() - this.startEpochMs);
  }

  startSpan(options: SpanStartOptions): ActiveSpanHandle {
    const spanId = createSpanId();
    const parentSpanId = options.parentSpanId ?? this.rootSpanId;
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const startOffsetMs = Math.max(0, startedMs - this.startEpochMs);
    const sanitizedInput =
      options.input !== undefined
        ? sanitizeTraceValue(options.input)
        : undefined;
    let ended = false;

    return {
      traceId: this.traceId,
      spanId,
      parentSpanId,
      startedAt,
      startOffsetMs,
      end: (finish: SpanFinishOptions) => {
        if (ended) {
          const existing = this.childSpans.find((s) => s.span_id === spanId);
          if (existing) return existing;
        }
        ended = true;
        const durationMs = Math.max(0, Date.now() - startedMs);
        const mergedAttrs =
          options.attributes || finish.attributes
            ? { ...(options.attributes ?? {}), ...(finish.attributes ?? {}) }
            : undefined;
        const span: TraceSpan = {
          trace_id: this.traceId,
          span_id: spanId,
          parent_span_id: parentSpanId,
          name: options.name,
          kind: options.kind,
          status: finish.status,
          started_at: startedAt,
          start_offset_ms: startOffsetMs,
          duration_ms: durationMs,
          ...(typeof options.round === "number" ? { round: options.round } : {}),
          detail: finish.detail,
          ...(sanitizedInput !== undefined ? { input: sanitizedInput } : {}),
          ...(finish.output !== undefined
            ? { output: sanitizeTraceValue(finish.output) }
            : {}),
          ...(finish.usage ? { usage: finish.usage } : {}),
          ...(typeof finish.cacheHit === "boolean"
            ? { cache_hit: finish.cacheHit }
            : {}),
          ...(finish.errorCode ? { error_code: finish.errorCode } : {}),
          ...(mergedAttrs && Object.keys(mergedAttrs).length > 0
            ? { attributes: mergedAttrs }
            : {}),
        };
        this.childSpans.push(span);
        this.onSpanEnd?.(span);
        return span;
      },
    };
  }

  recordSpan(
    options: SpanStartOptions &
      SpanFinishOptions & {
        durationMs?: number;
        startOffsetMs?: number;
        startedAt?: string;
      },
  ): TraceSpan {
    const spanId = createSpanId();
    const nowMs = Date.now();
    const durationMs = Math.max(0, options.durationMs ?? 0);
    const startOffsetMs = Math.max(
      0,
      options.startOffsetMs ?? Math.max(0, nowMs - this.startEpochMs - durationMs),
    );
    const startedAt =
      options.startedAt ??
      new Date(this.startEpochMs + startOffsetMs).toISOString();
    const span: TraceSpan = {
      trace_id: this.traceId,
      span_id: spanId,
      parent_span_id: options.parentSpanId ?? this.rootSpanId,
      name: options.name,
      kind: options.kind,
      status: options.status,
      started_at: startedAt,
      start_offset_ms: startOffsetMs,
      duration_ms: durationMs,
      ...(typeof options.round === "number" ? { round: options.round } : {}),
      detail: options.detail,
      ...(options.input !== undefined
        ? { input: sanitizeTraceValue(options.input) }
        : {}),
      ...(options.output !== undefined
        ? { output: sanitizeTraceValue(options.output) }
        : {}),
      ...(options.usage ? { usage: options.usage } : {}),
      ...(typeof options.cacheHit === "boolean"
        ? { cache_hit: options.cacheHit }
        : {}),
      ...(options.errorCode ? { error_code: options.errorCode } : {}),
      ...(options.attributes && Object.keys(options.attributes).length > 0
        ? { attributes: options.attributes }
        : {}),
    };
    this.childSpans.push(span);
    this.onSpanEnd?.(span);
    return span;
  }

  finishRoot(options: {
    status: TraceSpan["status"];
    detail: string;
    output?: unknown;
    usage?: TokenUsage;
    errorCode?: string;
    attributes?: Record<string, string | number | boolean>;
  }): { traceId: string; spans: TraceSpan[] } {
    if (this.rootSpan) {
      return {
        traceId: this.traceId,
        spans: this.getSpans(),
      };
    }
    const totalDurationMs = Math.max(0, Date.now() - this.startEpochMs);
    const mergedAttrs = {
      ...this.rootAttributes,
      ...(options.attributes ?? {}),
    };
    this.rootSpan = {
      trace_id: this.traceId,
      span_id: this.rootSpanId,
      name: this.rootName,
      kind: "agent",
      status: options.status,
      started_at: this.startedAt,
      start_offset_ms: 0,
      duration_ms: totalDurationMs,
      detail: options.detail,
      ...(options.output !== undefined
        ? { output: sanitizeTraceValue(options.output) }
        : {}),
      ...(options.usage ? { usage: options.usage } : {}),
      ...(options.errorCode ? { error_code: options.errorCode } : {}),
      ...(Object.keys(mergedAttrs).length > 0 ? { attributes: mergedAttrs } : {}),
    };
    return {
      traceId: this.traceId,
      spans: this.getSpans(),
    };
  }

  getRootSpan(): TraceSpan | null {
    return this.rootSpan;
  }

  getSpans(): TraceSpan[] {
    const sortedChildren = [...this.childSpans].sort(
      (a, b) => a.start_offset_ms - b.start_offset_ms,
    );
    return this.rootSpan ? [this.rootSpan, ...sortedChildren] : sortedChildren;
  }
}

export type TraceReplayBundle = {
  schema_version: "biolens.trace.v1";
  exported_at: string;
  trace_id: string;
  model: string;
  active_skills?: ActiveSkill[];
  usage?: TokenUsage;
  cumulative_usage?: TokenUsage;
  spans: TraceSpan[];
  pipeline_trace: PipelineTraceStep[];
};

export function buildTraceReplayBundle(params: {
  traceId?: string;
  model: string;
  spans?: TraceSpan[];
  pipelineTrace: PipelineTraceStep[];
  activeSkills?: ActiveSkill[];
  usage?: TokenUsage;
  cumulativeUsage?: TokenUsage;
}): TraceReplayBundle {
  return {
    schema_version: "biolens.trace.v1",
    exported_at: new Date().toISOString(),
    trace_id:
      params.traceId ??
      params.spans?.[0]?.trace_id ??
      createTraceId(),
    model: params.model,
    ...(params.activeSkills?.length ? { active_skills: params.activeSkills } : {}),
    ...(params.usage ? { usage: params.usage } : {}),
    ...(params.cumulativeUsage ? { cumulative_usage: params.cumulativeUsage } : {}),
    spans: params.spans ?? [],
    pipeline_trace: params.pipelineTrace,
  };
}
