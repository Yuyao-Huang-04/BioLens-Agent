import { NextResponse } from "next/server";
import {
  chatWithGemma,
  GenAIServiceError,
  mapGenAIError,
} from "@/lib/genai";
import {
  createSseResponse,
  isAllowedModelId,
  resolveModelSpec,
  wantsEventStream,
} from "@/lib/harness";
import { emitMockChatSse, resolveMockChatResponse } from "@/lib/mock-data";
import {
  type AgentChatResponse,
  ChatRequestSchema,
} from "@/lib/schema";

export const maxDuration = 120;
import { RequestBudget } from "@/lib/harness/request-budget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const budget = new RequestBudget("chat", request.signal);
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

  const parsedInput = ChatRequestSchema.safeParse(rawBody);
  if (!parsedInput.success) {
    const firstIssue = parsedInput.error.issues[0];
    return NextResponse.json(
      {
        error: firstIssue?.message || "对话参数校验失败。",
        code: "VALIDATION_ERROR",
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
        await emitMockChatSse(input, emit, request.signal);
      }, request.signal);
    }
    return NextResponse.json(resolveMockChatResponse(input));
  }

  if (streamRequested) {
    return createSseResponse(async (emit) => {
      let activeTraceId: string | undefined;
      try {
        const chatRes = await chatWithGemma({
          requestStartedAt: budget.startedAt,
          messages: input.messages,
          identificationContext: input.identificationContext,
          signal: request.signal,
          onEvent: (event) => {
            if ("trace_id" in event && event.trace_id) {
              activeTraceId = event.trace_id;
            }
            emit(event);
          },
          streamModel: true,
          modelId: modelSpec.id,
          thinkingLevel: modelSpec.thinkingLevel,
        });

        const response: AgentChatResponse = {
          reply_markdown: chatRes.reply_markdown,
          thinking_summary: chatRes.thinking_summary,
          pipeline_trace: chatRes.pipelineTrace,
          trace_id: chatRes.traceId,
          trace_spans: chatRes.traceSpans,
          active_skills:
            chatRes.activeSkills.length > 0 ? chatRes.activeSkills : undefined,
          usage: chatRes.usage,
          cumulative_usage: chatRes.cumulativeUsage,
          model: modelSpec.id,
          thinking_level: modelSpec.thinkingLevel,
        };

        budget.check();
        emit({
          type: "final_result",
          trace_id: chatRes.traceId,
          kind: "chat",
          data: response,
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
    const chatRes = await chatWithGemma({
      requestStartedAt: budget.startedAt,
      messages: input.messages,
      identificationContext: input.identificationContext,
      signal: request.signal,
      streamModel: false,
      modelId: modelSpec.id,
      thinkingLevel: modelSpec.thinkingLevel,
    });

    const response: AgentChatResponse = {
      reply_markdown: chatRes.reply_markdown,
      thinking_summary: chatRes.thinking_summary,
      pipeline_trace: chatRes.pipelineTrace,
      trace_id: chatRes.traceId,
      trace_spans: chatRes.traceSpans,
      active_skills:
        chatRes.activeSkills.length > 0 ? chatRes.activeSkills : undefined,
      usage: chatRes.usage,
      cumulative_usage: chatRes.cumulativeUsage,
      model: modelSpec.id,
      thinking_level: modelSpec.thinkingLevel,
    };

    budget.check();
    return NextResponse.json(response);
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
