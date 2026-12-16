import { trialScope } from "./trial-scope";
import type { FunctionCall, FunctionDeclaration, Part } from "@google/genai";
import type { PipelineTraceStep } from "../schema";
import type { SkillMetadata } from "../skills";
import { createAbortedError } from "./model-client";
import { conservationNamesMatch, findMatchingInLoopInaturalist, findReusableInLoopConservation } from "./evidence";
import { canExecuteTool } from "./policy";
import {
  LookupConservationArgsSchema,
  lookupConservationTool,
  lookupWikipediaTool,
  readWikipediaSectionsTool,
  readSkillTool,
  searchReferenceImagesTool,
  verifyINaturalistTool,
} from "./tools";
import { sanitizeTraceValue } from "./trace";
import type {
  ToolCallRecord,
  ToolContext,
  ToolDefinition,
  ToolExecutionOutcome,
  ToolName,
  ToolProfile,
} from "./types";

function canonicalizeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return JSON.stringify(args ?? null);
  if (Array.isArray(args)) {
    return `[${args.map(canonicalizeArgs).join(",")}]`;
  }
  const entries = Object.entries(args as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeArgs(v)}`).join(",")}}`;
}

function createToolTimeoutSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let didTimeout = false;

  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort(new Error(`Tool execution timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

type PreparedExecution =
  | { kind: "join"; call: FunctionCall; signature: string }
  | {
      kind: "immediate";
      call: FunctionCall;
      outcome: ToolExecutionOutcome;
      durationMs: number;
    }
  | {
      kind: "run";
      call: FunctionCall;
      tool: ToolDefinition;
      parsedArgs: unknown;
      signature: string;
    };

export type BatchExecutionResult = {
  toolParts: Part[];
  traceSteps: PipelineTraceStep[];
  records: ToolCallRecord[];
};

export type BatchTrackingState = {
  toolCallCounts: Map<ToolName, number>;
  completedSignatures: Set<string>;
};

export function createBatchTrackingState(): BatchTrackingState {
  return {
    toolCallCounts: new Map(),
    completedSignatures: new Set(),
  };
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register<TArgs, TPrepared = unknown>(tool: ToolDefinition<TArgs, TPrepared>): this {
    this.tools.set(tool.name, tool as ToolDefinition);
    return this;
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  listForProfile(profile: ToolProfile): ToolDefinition[] {
    const result: ToolDefinition[] = [];
    for (const name of profile.allowedTools) {
      const tool = this.tools.get(name);
      if (tool && canExecuteTool(profile, tool).allowed) {
        result.push(tool);
      }
    }
    return result;
  }

  buildFunctionDeclarations(
    profile: ToolProfile,
    catalog: SkillMetadata[],
  ): FunctionDeclaration[] {
    return this.listForProfile(profile).map((tool) =>
      tool.buildDeclaration(catalog),
    );
  }

  /**
   * Validate, enforce profile permissions/quotas, and execute a round's tool calls
   * concurrently using `Promise.allSettled` with per-tool timeout and error isolation.
   */
  async executeBatch(
    calls: FunctionCall[],
    profile: ToolProfile,
    ctx: ToolContext,
    tracking: BatchTrackingState,
    round: number,
    parentSpanId?: string,
    callMetadata?: ReadonlyMap<FunctionCall, { initiator: ToolContext["initiator"]; parentSpanId?: string }>,
  ): Promise<BatchExecutionResult> {
    if (ctx.signal?.aborted) {
      throw createAbortedError();
    }

    const recordConservationFailure = (call: FunctionCall, outcome: ToolExecutionOutcome) => {
      if (call.name !== "lookup_conservation" || outcome.ok ||
        !["TOOL_TIMEOUT", "TOOL_EXECUTION_ERROR", "TOOL_LIMIT_REACHED", "TOOL_NOT_ALLOWED"].includes(outcome.errorCode ?? "")) return;
      const args = LookupConservationArgsSchema.safeParse(call.args);
      if (args.success) (ctx.evidence.conservationFailures ??= []).push({
        scientificName: args.data.scientific_name, category: args.data.category, errorCode: outcome.errorCode!,
      });
    };

    // Synchronous pre-pass: policy checks, argument validation, dedup and quota reservation
    // before launching concurrent promises so parallel tool calls cannot race on limits.
    const batchSkillIds = new Set<string>();
    const scheduledSignatures = new Set<string>();
    let reservedSkillSlots = ctx.loadedSkills.size;
    const prepared: PreparedExecution[] = calls.map((call) => {
      const name = call.name ?? "";
      const tool = this.tools.get(name);

      if (!tool) {
        return {
          kind: "immediate",
          call,
          durationMs: 0,
          outcome: {
            ok: false,
            status: "degraded",
            traceStep: "tool_error",
            errorCode: "UNKNOWN_TOOL",
            detail: `模型调用了未注册工具 ${name || "(空名称)"}，已拒绝并把错误返回模型以便修正。`,
            response: {
              error: {
                code: "UNKNOWN_TOOL",
                message: `未知工具 ${name}。本轮仅允许调用：${profile.allowedTools.join(", ")}。`,
              },
            },
          },
        };
      }

      const permissionCheck = canExecuteTool(profile, tool);
      if (!permissionCheck.allowed) {
        return {
          kind: "immediate",
          call,
          durationMs: 0,
          outcome: {
            ok: false,
            status: "degraded",
            traceStep: "tool_policy",
            errorCode: "TOOL_NOT_ALLOWED",
            detail: `工具策略拦截：${permissionCheck.reason}`,
            response: {
              error: {
                code: "TOOL_NOT_ALLOWED",
                message: permissionCheck.reason,
              },
            },
          },
        };
      }

      const parsed = tool.schema.safeParse(call.args);
      if (!parsed.success) {
        const isSkill = tool.name === "read_skill";
        const issueText = parsed.error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join(".") || "args"}: ${issue.message}`)
          .join("; ");
        return {
          kind: "immediate",
          call,
          durationMs: 0,
          outcome: {
            ok: false,
            status: "degraded",
            traceStep: isSkill ? "skill_load" : `tool_${tool.name}`,
            errorCode: isSkill ? "INVALID_SKILL_CALL" : "INVALID_TOOL_ARGS",
            detail: isSkill
              ? "工具名称或参数无效，未披露任何 Skill 正文；已将错误返回模型以便修正。"
              : `工具 ${tool.name} 参数校验失败（${issueText}），已将错误返回模型以便修正。`,
            response: {
              error: {
                code: isSkill ? "INVALID_SKILL_CALL" : "INVALID_TOOL_ARGS",
                message: isSkill
                  ? "只能调用 read_skill，参数须为目录内的 skill_id 与非空 reason，不接受路径、未知 ID 或额外参数。"
                  : `工具 ${tool.name} 参数无效（${issueText}），请修正参数后重试。`,
              },
            },
          },
        };
      }

      if (tool.name === "read_skill") {
        const skillArgs = parsed.data as { skill_id: string; reason: string };
        const metadata = ctx.catalog.find((s) => s.id === skillArgs.skill_id);
        if (!metadata) {
          return {
            kind: "immediate",
            call,
            durationMs: 0,
            outcome: {
              ok: false,
              status: "degraded",
              traceStep: "skill_load",
              errorCode: "INVALID_SKILL_CALL",
              detail:
                "工具名称或参数无效，未披露任何 Skill 正文；已将错误返回模型以便修正。",
              response: {
                error: {
                  code: "INVALID_SKILL_CALL",
                  message:
                    "只能调用 read_skill，参数须为目录内的 skill_id 与非空 reason，不接受路径、未知 ID 或额外参数。",
                },
              },
            },
          };
        }
        if (
          ctx.loadedSkills.has(skillArgs.skill_id) ||
          batchSkillIds.has(skillArgs.skill_id)
        ) {
          return {
            kind: "immediate",
            call,
            durationMs: 0,
            outcome: {
              ok: true,
              status: "skipped",
              traceStep: "skill_load",
              detail: `${metadata.title}(${skillArgs.skill_id}) 已加载，未重复注入正文。模型理由：${skillArgs.reason}`,
              response: {
                output: {
                  skill_id: skillArgs.skill_id,
                  already_loaded: true,
                  message:
                    "完整规范已在本轮此前的工具结果中，请直接使用，无需重复读取。",
                },
              },
            },
          };
        }
        if (reservedSkillSlots >= ctx.maxSkills) {
          return {
            kind: "immediate",
            call,
            durationMs: 0,
            outcome: {
              ok: false,
              status: "degraded",
              traceStep: "skill_load",
              errorCode: "SKILL_LIMIT_REACHED",
              detail: "已达到 Skill 加载数量上限，未披露更多正文。",
              response: {
                error: {
                  code: "SKILL_LIMIT_REACHED",
                  message: "已达到本轮 Skill 加载数量上限，请使用已有规范完成回答。",
                },
              },
            },
          };
        }
        batchSkillIds.add(skillArgs.skill_id);
        reservedSkillSlots += 1;
      } else {
        const signature = `${tool.name}:${canonicalizeArgs(parsed.data)}`;
        const args = parsed.data as { scientific_name?: string; category?: "plant" | "animal" | "insect" | "fungi" };
        const conservationCanRefresh = tool.name === "lookup_conservation" && args.scientific_name && args.category && (
          calls.some((candidate) => candidate.name === "verify_inaturalist" &&
            conservationNamesMatch(String(candidate.args?.query ?? ""), args.scientific_name!, args.category!)) ||
          !findReusableInLoopConservation(ctx.evidence, args.scientific_name, args.category,
            findMatchingInLoopInaturalist(ctx.evidence, args.scientific_name)?.result ?? { verified: false, reason: "not_found" })
        );
        if (tracking.completedSignatures.has(signature) && !conservationCanRefresh) {
          return {
            kind: "immediate",
            call,
            durationMs: 0,
            outcome: {
              ok: true,
              status: "skipped",
              traceStep: "doom_loop_guard",
              detail: `检测到重复调用 ${tool.name}（参数与本轮此前成功调用一致），直接跳过并提示模型复用已有证据。`,
              response: {
                output: {
                  already_executed: true,
                  message:
                    "相同参数的工具调用已在本轮执行过，请直接使用此前返回的工具结果并推进结论，不要重复调用。",
                },
              },
            },
          };
        }

        // Reserve a single quota slot for identical calls in the same batch. Each native
        // call ID still receives its own response, but shares the actual work and result.
        if (scheduledSignatures.has(signature)) return { kind: "join", call, signature };

        const limit = profile.perToolMaxCalls[tool.name];
        const currentCount = tracking.toolCallCounts.get(tool.name) ?? 0;
        if (typeof limit === "number" && currentCount >= limit) {
          return {
            kind: "immediate",
            call,
            durationMs: 0,
            outcome: {
              ok: false,
              status: "degraded",
              traceStep: "tool_budget",
              errorCode: "TOOL_LIMIT_REACHED",
              detail: `工具 ${tool.name} 已达到本轮调用上限（${limit} 次），跳过执行。`,
              response: {
                error: {
                  code: "TOOL_LIMIT_REACHED",
                  message: `工具 ${tool.name} 已达到本轮调用上限（${limit} 次），请结合已有证据完成回答。`,
                },
              },
            },
          };
        }
        tracking.toolCallCounts.set(tool.name, currentCount + 1);
        scheduledSignatures.add(signature);
      }

      return {
        kind: "run",
        call,
        tool,
        parsedArgs: parsed.data,
        signature: `${tool.name}:${canonicalizeArgs(parsed.data)}`,
      };
    });

    type ExecutionResult = {
        call: FunctionCall;
        outcome: ToolExecutionOutcome;
        durationMs: number;
    };
    const executions = new Map<string, Promise<ExecutionResult>>();
    const inatDependencies = new Map<string, Promise<ExecutionResult>[]>();
    const execute = async (item: PreparedExecution): Promise<ExecutionResult> => {
        if (item.kind === "join") {
          const shared = await executions.get(item.signature)!;
          return execute({ kind: "immediate", call: item.call, durationMs: 0, outcome: {
            ...shared.outcome, traceStep: "tool_shared_result",
            detail: `复用同批 ${item.call.name} 调用的实际结果，未重复请求或占用工具配额。`,
          } });
        }
        const toolName = item.call.name ?? "unknown";
        const sanitizedInput = sanitizeTraceValue(item.call.args ?? {});
        const metadata = callMetadata?.get(item.call);
        const callParentSpanId = metadata?.parentSpanId ?? parentSpanId;
        const callCtx = metadata ? { ...ctx, initiator: metadata.initiator } : ctx;

        if (item.kind === "immediate") {
          recordConservationFailure(item.call, item.outcome);
          const isGuardrail =
            item.outcome.errorCode === "TOOL_NOT_ALLOWED" ||
            item.outcome.errorCode === "TOOL_LIMIT_REACHED" ||
            item.outcome.errorCode === "SKILL_LIMIT_REACHED" ||
            item.outcome.errorCode === "UNKNOWN_TOOL" ||
            item.outcome.errorCode === "INVALID_TOOL_ARGS" ||
            item.outcome.errorCode === "INVALID_SKILL_CALL" ||
            item.outcome.traceStep === "doom_loop_guard";

          const span = ctx.traceCollector?.recordSpan({
            name: isGuardrail ? `guardrail.${toolName}` : `tool.${toolName}`,
            kind: isGuardrail ? "guardrail" : "tool",
            parentSpanId: callParentSpanId,
            round,
            status: item.outcome.status,
            durationMs: item.durationMs,
            detail: item.outcome.detail,
            input: sanitizedInput,
            output: item.outcome.traceOutput ?? item.outcome.response,
            errorCode: item.outcome.errorCode,
            attributes: {
              tool: toolName,
              initiator: callCtx.initiator ?? "model",
              ...(item.call.id ? { call_id: item.call.id } : {}),
            },
          });

          if (ctx.onEvent && ctx.traceCollector) {
            ctx.onEvent({
              type: "tool_result",
              trace_id: ctx.traceCollector.traceId,
              span_id: span?.span_id ?? `sp_${toolName}_${round}`,
              parent_span_id: callParentSpanId,
              round,
              tool: toolName,
              ...(item.call.id ? { call_id: item.call.id } : {}),
              status: item.outcome.status,
              duration_ms: item.durationMs,
              detail: item.outcome.detail,
              output: sanitizeTraceValue(item.outcome.traceOutput ?? item.outcome.response),
              ...(item.outcome.errorCode ? { error_code: item.outcome.errorCode } : {}),
            });
          }

          return {
            call: item.call,
            outcome: item.outcome,
            durationMs: item.durationMs,
          };
        }

        const started = Date.now();
        const timeoutMs = item.tool.timeoutMs || profile.defaultToolTimeoutMs;
        let cleanup = () => {};
        let timedOut = () => false;

        const activeSpan = ctx.traceCollector?.startSpan({
          name: `tool.${item.tool.name}`,
          kind: "tool",
          parentSpanId: callParentSpanId,
          round,
          input: sanitizedInput,
          attributes: {
            tool: item.tool.name,
            initiator: callCtx.initiator ?? "model",
            permission: item.tool.permission,
            ...(item.call.id ? { call_id: item.call.id } : {}),
          },
        });

        if (ctx.onEvent && ctx.traceCollector && activeSpan) {
          ctx.onEvent({
            type: "tool_call",
            trace_id: ctx.traceCollector.traceId,
            span_id: activeSpan.spanId,
            parent_span_id: callParentSpanId,
            round,
            tool: item.tool.name,
            ...(item.call.id ? { call_id: item.call.id } : {}),
            input: sanitizedInput,
            started_at: activeSpan.startedAt,
            start_offset_ms: activeSpan.startOffsetMs,
          });
        }

        const finalizeToolSpan = (
          outcome: ToolExecutionOutcome,
          durationMs: number,
        ) => {
          recordConservationFailure(item.call, outcome);
          const span = activeSpan?.end({
            status: outcome.status,
            detail: outcome.detail,
            output: outcome.traceOutput ?? outcome.response,
            cacheHit: outcome.cacheHit,
            errorCode: outcome.errorCode,
          });
          if (ctx.onEvent && ctx.traceCollector) {
            ctx.onEvent({
              type: "tool_result",
              trace_id: ctx.traceCollector.traceId,
              span_id: span?.span_id ?? activeSpan?.spanId ?? `sp_${item.tool.name}`,
              parent_span_id: callParentSpanId,
              round,
              tool: item.tool.name,
              ...(item.call.id ? { call_id: item.call.id } : {}),
              status: outcome.status,
              duration_ms: durationMs,
              detail: outcome.detail,
              output: sanitizeTraceValue(outcome.traceOutput ?? outcome.response),
              ...(typeof outcome.cacheHit === "boolean"
                ? { cache_hit: outcome.cacheHit }
                : {}),
              ...(outcome.errorCode ? { error_code: outcome.errorCode } : {}),
            });
          }
        };

        try {
          if (ctx.signal?.aborted) throw createAbortedError();
          let initial: unknown;
          if (item.tool.prepare) {
            const localSpan = ctx.traceCollector?.startSpan({
              name: `tool.${item.tool.name}.prepare`, kind: "tool", round,
              parentSpanId: activeSpan?.spanId ?? callParentSpanId, input: sanitizedInput,
              attributes: { tool: item.tool.name, phase: "local_precheck", initiator: callCtx.initiator ?? "model" },
            });
            try {
              initial = item.tool.prepare(item.parsedArgs, callCtx);
              localSpan?.end({ status: "ok", detail: "国家保护名录本地初查完成，分类核验返回后合并完整保护结论。", output: { prepared: true } });
            } catch (err) {
              localSpan?.end({ status: "error", detail: "国家保护名录本地初查失败，已隔离并保留其他查询。", errorCode: "TOOL_EXECUTION_ERROR" });
              throw err;
            }
          }
          // Only merging the complete conservation result needs iNaturalist. The local
          // precheck above already ran while the independent network request was pending.
          if (item.tool.name === "lookup_conservation") {
            const parsed = LookupConservationArgsSchema.safeParse(item.parsedArgs);
            const dependencies = parsed.success ? [...inatDependencies].filter(([query]) =>
              conservationNamesMatch(query, parsed.data.scientific_name, parsed.data.category)).flatMap(([, tasks]) => tasks) : [];
            if (dependencies.length) await Promise.allSettled(dependencies);
            if (ctx.signal?.aborted) throw createAbortedError();
          }
          // Dependency waiting uses the upstream tool's timeout; this tool's own timeout
          // begins only when its final execution starts, as before.
          const timeout = createToolTimeoutSignal(timeoutMs, ctx.signal);
          cleanup = timeout.cleanup;
          timedOut = timeout.timedOut;
          const signal = timeout.signal;
          const timeoutGuard = new Promise<never>((_, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                if (ctx.signal?.aborted) {
                  reject(createAbortedError());
                } else {
                  reject(new Error(`TOOL_TIMEOUT:${timeoutMs}`));
                }
              },
              { once: true },
            );
          });

          const outcome = await Promise.race([
            item.tool.execute(item.parsedArgs, callCtx, signal, initial),
            timeoutGuard,
          ]);

          if (outcome.ok && item.tool.name !== "read_skill") {
            tracking.completedSignatures.add(item.signature);
          }

          const durationMs = Date.now() - started;
          finalizeToolSpan(outcome, durationMs);
          return {
            call: item.call,
            outcome,
            durationMs,
          };
        } catch (err) {
          if (ctx.signal?.aborted) {
            throw createAbortedError();
          }
          const durationMs = Date.now() - started;
          const isTimeout =
            timedOut() ||
            (err instanceof Error && err.message.startsWith("TOOL_TIMEOUT:"));
          // Preserve the failed attempt as model-visible evidence, so finalization and
          // backend reconciliation cannot accidentally retry it after the report is written.
          if (item.tool.name === "verify_inaturalist") {
            const args = item.parsedArgs as { query?: string; category_hint?: "plant" | "animal" | "insect" | "fungi" | "other"; use_capture_location?: boolean };
            if (args.query) ctx.evidence.inaturalist.push({
              query: args.query, categoryHint: args.category_hint, coordsUsed: args.use_capture_location !== false && Boolean(ctx.coords),
              result: { verified: false, reason: "timeout_or_error" }, durationMs,
            });
          }
          if (isTimeout) {
            const outcome: ToolExecutionOutcome = {
              ok: false,
              status: "degraded",
              traceStep: `tool_${item.tool.name}`,
              errorCode: "TOOL_TIMEOUT",
              detail: `工具 ${item.tool.name} 执行超过 ${timeoutMs}ms 已超时隔离，不影响同轮其他工具结果。`,
              response: {
                error: {
                  code: "TOOL_TIMEOUT",
                  message: `工具 ${item.tool.name} 请求超时（>${timeoutMs}ms），请基于已有证据继续作答，不必重复调用。`,
                },
              },
            };
            finalizeToolSpan(outcome, durationMs);
            return { call: item.call, durationMs, outcome };
          }
          const message =
            err instanceof Error ? err.message : "工具执行发生未知异常";
          const outcome: ToolExecutionOutcome = {
            ok: false,
            status: "degraded",
            traceStep: `tool_${item.tool.name}`,
            errorCode: "TOOL_EXECUTION_ERROR",
            detail: `工具 ${item.tool.name} 执行异常（${message}），已错误隔离并反馈模型。`,
            response: {
              error: {
                code: "TOOL_EXECUTION_ERROR",
                message: `工具 ${item.tool.name} 暂时执行失败，请基于其他可用证据保守作答。`,
              },
            },
          };
          finalizeToolSpan(outcome, durationMs);
          return { call: item.call, durationMs, outcome };
        } finally {
          cleanup();
        }
    };

    let queue = Promise.resolve();
    const launch = (item: PreparedExecution) => {
      if (!trialScope.getStore()?.serial) return execute(item);
      const work = queue.then(() => execute(item));
      queue = work.then(() => undefined, () => undefined);
      return work;
    };
    // Launch all valid iNaturalist calls first so dependency lookup is insensitive to
    // the order of native functionCalls. Requests still overlap with unrelated tools.
    for (const item of prepared) {
      if (item.kind !== "run" || item.tool.name !== "verify_inaturalist") continue;
      const execution = launch(item);
      executions.set(item.signature, execution);
      const query = (item.parsedArgs as { query?: string }).query ?? "";
      inatDependencies.set(query, [...(inatDependencies.get(query) ?? []), execution]);
    }
    const settled = await Promise.allSettled(prepared.map((item) => {
      if (item.kind !== "run") return execute(item);
      const existing = executions.get(item.signature);
      if (existing) return existing;
      const execution = launch(item);
      executions.set(item.signature, execution);
      return execution;
    }));

    // If the parent HTTP request was aborted, stop the loop immediately.
    if (ctx.signal?.aborted) {
      throw createAbortedError();
    }

    const toolParts: Part[] = [];
    const traceSteps: PipelineTraceStep[] = [];
    const records: ToolCallRecord[] = [];

    settled.forEach((result, index) => {
      const originalCall = calls[index];
      if (result.status === "fulfilled") {
        const { call, outcome, durationMs } = result.value;
        toolParts.push({
          functionResponse: {
            name: call.name!,
            ...(call.id ? { id: call.id } : {}),
            response: outcome.response,
          },
        });
        traceSteps.push({
          step: outcome.traceStep,
          status: outcome.status,
          duration_ms: durationMs,
          detail: outcome.detail,
        });
        records.push({
          round,
          tool: call.name ?? "unknown",
          ...(call.id ? { callId: call.id } : {}),
          status: outcome.status,
          duration_ms: durationMs,
          detail: outcome.detail,
          ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        });
      } else {
        const err = result.reason;
        if (err instanceof Error && err.name === "GenAIServiceError") {
          throw err;
        }
        const message = err instanceof Error ? err.message : "工具并发执行异常";
        toolParts.push({
          functionResponse: {
            name: originalCall.name!,
            ...(originalCall.id ? { id: originalCall.id } : {}),
            response: {
              error: {
                code: "TOOL_EXECUTION_ERROR",
                message: `工具 ${originalCall.name} 执行失败，请基于已有证据继续作答。`,
              },
            },
          },
        });
        traceSteps.push({
          step: `tool_${originalCall.name ?? "unknown"}`,
          status: "degraded",
          duration_ms: 0,
          detail: `工具 ${originalCall.name ?? "unknown"} 并发执行异常（${message}），已隔离。`,
        });
        records.push({
          round,
          tool: originalCall.name ?? "unknown",
          ...(originalCall.id ? { callId: originalCall.id } : {}),
          status: "degraded",
          duration_ms: 0,
          detail: `工具并发执行异常（${message}）`,
          errorCode: "TOOL_EXECUTION_ERROR",
        });
      }
    });

    return { toolParts, traceSteps, records };
  }
}

export function createDefaultToolRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register(readSkillTool)
    .register(verifyINaturalistTool)
    .register(lookupConservationTool)
    .register(lookupWikipediaTool)
    .register(readWikipediaSectionsTool)
    .register(searchReferenceImagesTool);
}
