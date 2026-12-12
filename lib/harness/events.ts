import type {
  AgentChatResponse,
  AgentIdentifyResponse,
  TraceSpan,
} from "../schema";
import type { ToolProfileName } from "./types";

export type AgentStreamEvent =
  | {
      type: "run_start";
      trace_id: string;
      profile: ToolProfileName;
      model: string;
      started_at: string;
      allowed_tools: string[];
      skill_count: number;
    }
  | {
      type: "thought_delta";
      trace_id: string;
      span_id: string;
      round: number;
      delta: string;
    }
  | {
      type: "answer_delta";
      trace_id: string;
      span_id: string;
      round: number;
      delta: string;
    }
  | {
      type: "tool_call";
      trace_id: string;
      span_id: string;
      parent_span_id?: string;
      round: number;
      tool: string;
      call_id?: string;
      input: unknown;
      started_at: string;
      start_offset_ms: number;
    }
  | {
      type: "tool_result";
      trace_id: string;
      span_id: string;
      parent_span_id?: string;
      round: number;
      tool: string;
      call_id?: string;
      status: "ok" | "skipped" | "degraded" | "error";
      duration_ms: number;
      detail: string;
      output?: unknown;
      cache_hit?: boolean;
      error_code?: string;
    }
  | {
      type: "verifier_check";
      trace_id: string;
      span_id: string;
      parent_span_id?: string;
      name: string;
      status: "ok" | "skipped" | "degraded" | "error";
      duration_ms: number;
      detail: string;
      issues?: string[];
    }
  | {
      type: "self_repair";
      trace_id: string;
      span_id: string;
      parent_span_id?: string;
      stage: string;
      reason: string;
      status: "ok" | "degraded";
      duration_ms: number;
      detail: string;
    }
  | {
      type: "span";
      trace_id: string;
      span: TraceSpan;
    }
  | {
      type: "final_result";
      trace_id: string;
      kind: "identify";
      data: AgentIdentifyResponse;
    }
  | {
      type: "final_result";
      trace_id: string;
      kind: "chat";
      data: AgentChatResponse;
    }
  | {
      type: "error";
      trace_id?: string;
      http_status: number;
      code: string;
      error: string;
    };

export type AgentEventListener = (event: AgentStreamEvent) => void;

export type LiveToolEntry = {
  spanId: string;
  round: number;
  tool: string;
  status: "running" | "ok" | "skipped" | "degraded" | "error";
  startedAtMs: number;
  durationMs?: number;
  detail?: string;
  cacheHit?: boolean;
  errorCode?: string;
  input?: unknown;
  output?: unknown;
};

export type LiveTimelineItem = {
  id: string;
  kind: "tool" | "verifier" | "repair" | "status";
  title: string;
  status: "running" | "ok" | "skipped" | "degraded" | "error";
  detail?: string;
  durationMs?: number;
  cacheHit?: boolean;
  errorCode?: string;
};

export type LiveAgentStreamState = {
  traceId?: string;
  profile?: ToolProfileName;
  model?: string;
  allowedTools: string[];
  activeRound: number;
  answerRound: number;
  thoughtText: string;
  answerPreview: string;
  tools: LiveToolEntry[];
  timeline: LiveTimelineItem[];
  spans: TraceSpan[];
};

export function createInitialLiveStreamState(): LiveAgentStreamState {
  return {
    allowedTools: [],
    activeRound: 0,
    answerRound: 0,
    thoughtText: "",
    answerPreview: "",
    tools: [],
    timeline: [],
    spans: [],
  };
}

export function reduceLiveStreamState(
  prev: LiveAgentStreamState,
  event: AgentStreamEvent,
): LiveAgentStreamState {
  switch (event.type) {
    case "run_start":
      return {
        ...prev,
        traceId: event.trace_id,
        profile: event.profile,
        model: event.model,
        allowedTools: event.allowed_tools,
        activeRound: 1,
        timeline: [
          ...prev.timeline,
          {
            id: `run-${event.trace_id}`,
            kind: "status",
            title: `启动 Agent Loop（${event.profile}）`,
            status: "ok",
            detail: `已发现 ${event.skill_count} 个领域 Skill，开放 ${event.allowed_tools.length} 个工具`,
          },
        ],
      };

    case "thought_delta":
      return {
        ...prev,
        traceId: prev.traceId ?? event.trace_id,
        activeRound: Math.max(prev.activeRound, event.round),
        thoughtText: prev.thoughtText + event.delta,
      };

    case "answer_delta": {
      const sameRound = prev.answerRound === event.round;
      return {
        ...prev,
        traceId: prev.traceId ?? event.trace_id,
        activeRound: Math.max(prev.activeRound, event.round),
        answerRound: event.round,
        answerPreview: sameRound ? prev.answerPreview + event.delta : event.delta,
      };
    }

    case "tool_call": {
      const entry: LiveToolEntry = {
        spanId: event.span_id,
        round: event.round,
        tool: event.tool,
        status: "running",
        startedAtMs: Date.now(),
        input: event.input,
      };
      return {
        ...prev,
        traceId: prev.traceId ?? event.trace_id,
        activeRound: Math.max(prev.activeRound, event.round),
        answerPreview: "",
        tools: [...prev.tools, entry],
        timeline: [
          ...prev.timeline,
          {
            id: event.span_id,
            kind: "tool",
            title: `调用 ${event.tool}`,
            status: "running",
            detail: `第 ${event.round} 轮工具执行中…`,
          },
        ],
      };
    }

    case "tool_result": {
      const nextTools = prev.tools.some((t) => t.spanId === event.span_id)
        ? prev.tools.map((t) =>
            t.spanId === event.span_id
              ? {
                  ...t,
                  status: event.status,
                  durationMs: event.duration_ms,
                  detail: event.detail,
                  cacheHit: event.cache_hit,
                  errorCode: event.error_code,
                  output: event.output,
                }
              : t,
          )
        : [
            ...prev.tools,
            {
              spanId: event.span_id,
              round: event.round,
              tool: event.tool,
              status: event.status,
              startedAtMs: Date.now(),
              durationMs: event.duration_ms,
              detail: event.detail,
              cacheHit: event.cache_hit,
              errorCode: event.error_code,
              output: event.output,
            },
          ];

      const hasTimelineItem = prev.timeline.some((item) => item.id === event.span_id);
      const updatedItem: LiveTimelineItem = {
        id: event.span_id,
        kind: "tool",
        title: event.tool,
        status: event.status,
        detail: event.detail,
        durationMs: event.duration_ms,
        cacheHit: event.cache_hit,
        errorCode: event.error_code,
      };
      const nextTimeline = hasTimelineItem
        ? prev.timeline.map((item) =>
            item.id === event.span_id ? updatedItem : item,
          )
        : [...prev.timeline, updatedItem];

      return {
        ...prev,
        tools: nextTools,
        timeline: nextTimeline,
      };
    }

    case "verifier_check":
      return {
        ...prev,
        timeline: [
          ...prev.timeline,
          {
            id: event.span_id,
            kind: "verifier",
            title: `Verifier · ${event.name}`,
            status: event.status,
            detail: event.detail,
            durationMs: event.duration_ms,
          },
        ],
      };

    case "self_repair":
      return {
        ...prev,
        ...(event.stage === "identify_finalization" ? { answerPreview: "" } : {}),
        timeline: [
          ...prev.timeline,
          {
            id: event.span_id,
            kind: "repair",
            title: `Self-Repair · ${event.stage}`,
            status: event.status,
            detail: event.detail,
            durationMs: event.duration_ms,
          },
        ],
      };

    case "span":
      return {
        ...prev,
        spans: [...prev.spans, event.span],
      };

    default:
      return prev;
  }
}
