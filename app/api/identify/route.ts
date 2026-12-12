import { experimentScope } from "@/lib/harness/experiment";
import { NextResponse } from "next/server";
import { normalizeAnimalProfile } from "@/lib/animal-profile";
import { animalTagsToMarkdown, normalizeAnimalTags } from "@/lib/animal-tags";
import {
  fungiReportToMarkdown,
  normalizeFungiProfile,
  normalizeFungiTags,
} from "@/lib/fungi-profile";
import {
  extractAuthorizedCoords,
  GenAIServiceError,
  identifyWithGemma,
  mapGenAIError,
} from "@/lib/genai";
import {
  createSseResponse,
  isAllowedModelId,
  reconcileIdentifyEvidence,
  resolveModelSpec,
  TraceCollector,
  wantsEventStream,
  type AgentEventListener,
} from "@/lib/harness";
import {
  insectReportToMarkdown,
  normalizeInsectProfile,
  normalizeInsectTags,
} from "@/lib/insect-profile";
import {
  emitMockIdentifySse,
  resolveMockIdentifyResponse,
} from "@/lib/mock-data";
import { normalizePlantProfile, plantProfileToMarkdown } from "@/lib/plant-profile";
import type { ReferenceGalleryPrefetch } from "@/lib/harness/gallery-prefetch";
import { addTokenUsage } from "@/lib/harness/model-client";
import {
  appendRiskNotes,
  enforceSafetyAndConfidenceRules,
  safeParseIdentifyAnswer,
} from "@/lib/safe-json";
import {
  type AgentIdentifyResponse,
  type IdentifyRequest,
  IdentifyRequestSchema,
  type PipelineTraceStep,
} from "@/lib/schema";

export const maxDuration = 120;
import { RequestBudget } from "@/lib/harness/request-budget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function executeIdentifyPipeline(params: {
  budget: RequestBudget;
  input: IdentifyRequest;
  signal?: AbortSignal;
  onEvent?: AgentEventListener;
  streamModel?: boolean;
  onTraceId?: (traceId: string) => void;
}): Promise<AgentIdentifyResponse> {
  const { input, signal, onEvent, streamModel, onTraceId } = params;
  const trace: PipelineTraceStep[] = [];
  const coords = extractAuthorizedCoords(input.context, input.images);
  const modelSpec = resolveModelSpec(input.model, {
    thinkingLevel: input.thinkingLevel,
  });
  const collector = new TraceCollector({
    name: "agent.identify",
    attributes: {
      profile: "identify",
      model: modelSpec.id,
      thinking_level: modelSpec.thinkingLevel,
      image_count: input.images.length,
    },
    onSpanEnd: (span) => {
      onEvent?.({
        type: "span",
        trace_id: span.trace_id,
        span,
      });
    },
  });
  onTraceId?.(collector.traceId);
  let galleryPrefetch: ReferenceGalleryPrefetch | undefined;

  try {
    // Step 1: Unified closed-loop Agent Runtime (Skills + external verification tools)
    const gemmaResult = await identifyWithGemma({
    requestStartedAt: params.budget.startedAt,
    images: input.images,
    userNote: input.userNote,
    context: input.context,
    previousAnalysis: input.previousAnalysis,
    coords,
    signal,
    traceCollector: collector,
    onEvent,
    streamModel,
    prefetchReferenceGallery: true,
    modelId: modelSpec.id,
    thinkingLevel: modelSpec.thinkingLevel,
  });
  galleryPrefetch = gemmaResult.galleryPrefetch;
  trace.push(...gemmaResult.pipelineTrace);

  // Step 2: 3-layer safe JSON parse + deterministic safety & invariant verifier
  const t1 = Date.now();
  const verifierSpan = collector.startSpan({
    name: "verifier.schema_and_safety",
    kind: "verifier",
    input: {
      answer_chars: gemmaResult.answerText.length,
      active_skills: gemmaResult.activeSkills.map((s) => s.id),
    },
  });

  const parseOutcome = safeParseIdentifyAnswer(gemmaResult.answerText);
  const preGuardStatus = parseOutcome.parsed.status;
  const preGuardRisk = parseOutcome.parsed.identification?.risk_notes ?? "";
  let payload = enforceSafetyAndConfidenceRules(parseOutcome.parsed);
  if (parseOutcome.layer === "degraded" || (payload.status === "identified" && !payload.identification)) {
    // Never present unstructured model claims as verified findings.
    payload = {
      status: "needs_more_info", degraded: true, clarification_questions: [],
      reply_markdown: "本次报告格式不完整，无法核验辨识结果。请使用原照片重新辨识。",
    };
    parseOutcome.detail = "报告结构不完整，已隐藏未经核验的原文。";
  }
  const verifierDuration = Date.now() - t1;

  trace.push({
    step: "json_parse",
    status: payload.degraded ? "degraded" : "ok",
    duration_ms: verifierDuration,
    detail: parseOutcome.detail,
  });

  const verifierIssues: string[] = [];
  const repairStages: Array<{ stage: string; reason: string; detail: string }> = [];

  if (payload.degraded) {
    verifierIssues.push("未形成有效报告，保留原照片供重试。");
  } else if (parseOutcome.layer === "extracted") {
    verifierIssues.push("原始响应包含围栏或冗余文本，触发第 2 层 JSON 提取。");
    repairStages.push({
      stage: "json_extract",
      reason: "模型输出非纯 JSON，执行外层对象提取与尾逗号修复",
      detail: parseOutcome.detail,
    });
  }

  if (
    preGuardStatus === "identified" &&
    payload.status === "needs_more_info" &&
    payload.identification &&
    payload.identification.confidence < 0.75
  ) {
    verifierIssues.push(
      `置信度 ${Math.round(payload.identification.confidence * 100)}% 低于 75% 门槛，强制转为补拍流程。`,
    );
    repairStages.push({
      stage: "confidence_gate",
      reason: "置信度低于 0.75，强制切换至 needs_more_info 并补充补拍引导",
      detail: `已将低置信度（${Math.round(payload.identification.confidence * 100)}%）结论拦截为补拍状态。`,
    });
  }

  if (
    payload.identification?.category === "fungi" &&
    payload.identification.risk_notes &&
    payload.identification.risk_notes !== preGuardRisk
  ) {
    verifierIssues.push("真菌报告缺少强制安全免责声明，已自动注入红线提醒。");
    repairStages.push({
      stage: "fungi_safety_guard",
      reason: "野生真菌强制安全红线兜底注入",
      detail: "已自动补全“图像识别无法作为可食用依据”安全警示。",
    });
  }

  const biologicalCategory = payload.identification?.category;
  if (
    payload.status === "identified" &&
    biologicalCategory &&
    ["plant", "animal", "fungi", "insect"].includes(biologicalCategory) &&
    !gemmaResult.activeSkills.some((s) => s.id === biologicalCategory)
  ) {
    verifierIssues.push(
      `最终类群为 ${biologicalCategory}，但本轮未加载对应领域 Skill 规范。`,
    );
  }

  const verifierStatus =
    payload.degraded ? "degraded" : "ok";
  const verifierDetail =
    verifierIssues.length > 0
      ? `${parseOutcome.detail} 校验发现 ${verifierIssues.length} 项需护栏处理：${verifierIssues.join(" ")}`
      : `${parseOutcome.detail} Schema、置信度门槛与安全红线校验全部通过。`;

  const closedVerifierSpan = verifierSpan.end({
    status: verifierStatus,
    detail: verifierDetail,
    output: {
      parse_layer: parseOutcome.layer,
      status: payload.status,
      category: payload.identification?.category ?? null,
      issues: verifierIssues,
    },
  });

  onEvent?.({
    type: "verifier_check",
    trace_id: collector.traceId,
    span_id: closedVerifierSpan.span_id,
    parent_span_id: closedVerifierSpan.parent_span_id,
    name: closedVerifierSpan.name,
    status: closedVerifierSpan.status,
    duration_ms: closedVerifierSpan.duration_ms,
    detail: verifierDetail,
    issues: verifierIssues,
  });

  for (const repair of repairStages) {
    const repairSpan = collector.recordSpan({
      name: `repair.${repair.stage}`,
      kind: "repair",
      parentSpanId: closedVerifierSpan.span_id,
      status: "ok",
      durationMs: 0,
      detail: repair.detail,
      output: { stage: repair.stage, reason: repair.reason },
    });
    onEvent?.({
      type: "self_repair",
      trace_id: collector.traceId,
      span_id: repairSpan.span_id,
      parent_span_id: repairSpan.parent_span_id,
      stage: repair.stage,
      reason: repair.reason,
      status: "ok",
      duration_ms: 0,
      detail: repair.detail,
    });
  }

  // Step 3: Reconcile closed-loop tool evidence with deterministic verification & safety invariants
  const experiment = experimentScope.getStore();
  const reconciled = experiment?.reconcile === false ? { payload, trace: [] } : await params.budget.run((stageSignal) => reconcileIdentifyEvidence({
    payload,
    evidence: experiment?.refresh ? { ...gemmaResult.evidence, identities: [], inaturalist: [], conservation: [] } : gemmaResult.evidence,
    coords,
    userNote: input.userNote,
    signal: stageSignal,
    traceCollector: collector,
    onEvent,
    modelId: modelSpec.id,
    galleryPrefetch,
  }));
  payload = reconciled.payload;
  trace.push(...reconciled.trace);
  if (galleryPrefetch) gemmaResult.cumulativeUsage = addTokenUsage(gemmaResult.cumulativeUsage, galleryPrefetch.usage);

  const finalIdentification = payload.identification;
  const isFinishedIdentification =
    !payload.degraded &&
    payload.status === "identified" &&
    Boolean(finalIdentification);
  if (
    isFinishedIdentification &&
    finalIdentification?.category === "plant" &&
    finalIdentification.plant_profile
  ) {
    finalIdentification.plant_profile = normalizePlantProfile(
      finalIdentification.plant_profile,
      finalIdentification,
    );
    payload.reply_markdown = plantProfileToMarkdown(
      finalIdentification.plant_profile,
    );
    delete finalIdentification.plant_profile.notice_type;
  }
  if (
    isFinishedIdentification &&
    finalIdentification?.category === "animal" &&
    finalIdentification.animal_tags
  ) {
    finalIdentification.animal_tags = normalizeAnimalTags(
      finalIdentification.animal_tags,
      finalIdentification,
    );
    finalIdentification.animal_profile = normalizeAnimalProfile(
      finalIdentification.animal_profile,
      finalIdentification,
    );
    payload.reply_markdown = animalTagsToMarkdown(
      payload.reply_markdown,
      finalIdentification.animal_tags,
      finalIdentification.animal_appearance,
      finalIdentification.animal_profile,
    );
  }
  if (
    isFinishedIdentification &&
    finalIdentification?.category === "insect" &&
    finalIdentification.insect_tags
  ) {
    finalIdentification.insect_tags = normalizeInsectTags(
      finalIdentification.insect_tags,
      finalIdentification,
    );
    finalIdentification.insect_profile = normalizeInsectProfile(
      finalIdentification.insect_profile,
      finalIdentification,
    );
    payload.reply_markdown = insectReportToMarkdown(
      payload.reply_markdown,
      finalIdentification.insect_tags,
      finalIdentification.insect_appearance,
      finalIdentification.insect_profile,
    );
    delete finalIdentification.insect_profile.health_risk_section;
  }
  if (
    isFinishedIdentification &&
    finalIdentification?.category === "fungi" &&
    finalIdentification.fungi_tags
  ) {
    finalIdentification.fungi_tags = normalizeFungiTags(
      finalIdentification.fungi_tags,
      finalIdentification,
    );
    finalIdentification.fungi_profile = normalizeFungiProfile(
      finalIdentification.fungi_profile,
      finalIdentification,
    );
    payload.reply_markdown = fungiReportToMarkdown(
      payload.reply_markdown,
      finalIdentification.fungi_tags,
      finalIdentification.fungi_appearance,
      finalIdentification.fungi_profile,
    );
  }

  if (
    finalIdentification &&
    (!isFinishedIdentification ||
      (!finalIdentification.plant_profile &&
        !finalIdentification.animal_profile &&
        !finalIdentification.insect_profile &&
        !finalIdentification.fungi_profile))
  ) {
    payload.reply_markdown = appendRiskNotes(
      payload.reply_markdown,
      finalIdentification.risk_notes,
    );
  }

  params.budget.check();
  const finalizedTrace = collector.finishRoot({
    status: payload.degraded ? "degraded" : "ok",
    detail: finalIdentification
      ? `完成物种辨识与核验：${finalIdentification.common_name}（${payload.status}）。`
      : `完成识别判定（${payload.status}）。`,
    usage: gemmaResult.cumulativeUsage,
    output: {
      status: payload.status,
      common_name: finalIdentification?.common_name ?? null,
      scientific_name: finalIdentification?.scientific_name ?? null,
      confidence: finalIdentification?.confidence ?? null,
      tool_calls: gemmaResult.toolCalls.length,
    },
  });

  return {
    ...payload,
    thinking_summary: gemmaResult.thinkingText || undefined,
    pipeline_trace: trace,
    trace_id: finalizedTrace.traceId,
    trace_spans: finalizedTrace.spans,
    active_skills:
      gemmaResult.activeSkills.length > 0
        ? gemmaResult.activeSkills
        : undefined,
    usage: gemmaResult.usage,
    cumulative_usage: gemmaResult.cumulativeUsage,
    model: modelSpec.id,
    thinking_level: modelSpec.thinkingLevel,
  };
  } catch (err) {
    const mapped =
      err instanceof GenAIServiceError
        ? err
        : mapGenAIError(err, signal, modelSpec.displayName);
    if (mapped.code === "RUN_BUDGET_EXCEEDED" &&
        !collector.getSpans().some(s => s.name === "guardrail.run_budget" && s.error_code === mapped.code)) {
      collector.recordSpan({
        name: "guardrail.run_budget", kind: "guardrail", status: "error",
        durationMs: 0, errorCode: mapped.code, detail: mapped.userMessage,
        output: { elapsed_ms: Date.now() - params.budget.startedAt, reason: "wall_time_hard_limit" },
      });
    }
    collector.finishRoot({
      status: "error",
      detail: mapped.userMessage,
      errorCode: mapped.code,
      output: { error_code: mapped.code },
    });
    const rootSpan = collector.getRootSpan();
    if (rootSpan) {
      onEvent?.({
        type: "span",
        trace_id: collector.traceId,
        span: rootSpan,
      });
    }
    throw err;
  } finally {
    galleryPrefetch?.cancel();
  }
}

export async function POST(request: Request) {
  const budget = new RequestBudget("identify", request.signal);
  let rawBody: unknown;
  try {
    rawBody = await budget.run(() => request.json());
  } catch (err) {
    if (err instanceof GenAIServiceError) {
      return NextResponse.json({ error: err.userMessage, code: err.code }, { status: err.httpStatus });
    }
    return NextResponse.json(
      { error: "请求体不是合法的 JSON 格式。", code: "INVALID_JSON" },
      { status: 400 },
    );
  }

  const parsedInput = IdentifyRequestSchema.safeParse(rawBody);
  if (!parsedInput.success) {
    const firstIssue = parsedInput.error.issues[0];
    return NextResponse.json(
      {
        error: firstIssue?.message || "请求参数校验失败。",
        code: "VALIDATION_ERROR",
        issues: parsedInput.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
      { status: 400 },
    );
  }

  const input = parsedInput.data;
  if (input.model && !isAllowedModelId(input.model)) {
    return NextResponse.json(
      {
        error: `不支持的模型「${input.model}」，请从允许的模型列表中选择。`,
        code: "UNSUPPORTED_MODEL",
      },
      { status: 400 },
    );
  }
  const modelSpec = resolveModelSpec(input.model, {
    thinkingLevel: input.thinkingLevel,
  });
  const streamRequested = wantsEventStream(request);

  if (process.env.MOCK_MODE === "true") {
    if (streamRequested) {
      return createSseResponse(async (emit) => {
        await emitMockIdentifySse(input, emit, request.signal);
      }, request.signal);
    }
    const mockResponse = resolveMockIdentifyResponse(input);
    return NextResponse.json(mockResponse);
  }

  if (streamRequested) {
    return createSseResponse(async (emit) => {
      let activeTraceId: string | undefined;
      try {
        const finalResponse = await executeIdentifyPipeline({
          budget,
          input,
          signal: request.signal,
          onEvent: emit,
          streamModel: true,
          onTraceId: (id) => {
            activeTraceId = id;
          },
        });
        emit({
          type: "final_result",
          trace_id: finalResponse.trace_id ?? activeTraceId ?? "",
          kind: "identify",
          data: finalResponse,
        });
      } catch (err) {
        const mapped =
          err instanceof GenAIServiceError
            ? err
            : mapGenAIError(err, request.signal, modelSpec.displayName);
        emit({
          type: "error",
          ...(activeTraceId ? { trace_id: activeTraceId } : {}),
          http_status: mapped.httpStatus,
          code: mapped.code,
          error: mapped.userMessage,
        });
      }
    }, request.signal);
  }

  try {
    const finalResponse = await executeIdentifyPipeline({
      budget,
      input,
      signal: request.signal,
      streamModel: false,
    });
    return NextResponse.json(finalResponse);
  } catch (err) {
    const mapped =
      err instanceof GenAIServiceError
        ? err
        : mapGenAIError(err, request.signal, modelSpec.displayName);
    return NextResponse.json(
      { error: mapped.userMessage, code: mapped.code },
      { status: mapped.httpStatus },
    );
  }
}
