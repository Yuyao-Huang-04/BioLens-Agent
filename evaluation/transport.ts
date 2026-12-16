import { clearArticleCache } from "../lib/wikipedia-article";
import { existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { clearINaturalistCache } from "../lib/inaturalist";
import { clearWikipediaCache } from "../lib/wikipedia";
import { clearCommonsCache } from "../lib/wikimedia-commons";
import { resolveModelSpec, type HarnessThinkingLevel } from "../lib/model-spec";
import { hash, json, root, type Mode, type Config } from "./config";
import type {
  ModelCallPurpose,
  ModelCallRole,
  ModelRequestRecord,
  ModelRequestUsage,
  Sample,
  Step,
  Trial,
} from "./schema";

const fixed = z.record(z.string(), z.object({ status: z.number().default(200), body: z.unknown() }));
const COMMONS_REVIEW_SYSTEM_MARKER =
  "你是 BioLens 的参考照片审核员。只审核图片与当前识别对象是否匹配，不重新生成正文、不替用户改判物种。";
const COMMONS_REVIEW_ORIGINAL_MARKER = "以下是用户原图（判断参照，不是待选参考图）：";

let slot = 0;
export async function pace(interval: number, signal?: AbortSignal) {
  const start = Date.now(),
    next = Math.max(start, slot);
  slot = next + interval;
  if (next > start) await wait(next - start, undefined, { signal });
  return Date.now() - start;
}

function scripted(reply: NonNullable<Step["replies"]>[number], stream: boolean) {
  if (typeof reply !== "string" && "http" in reply) {
    return Response.json({ error: { code: reply.http, message: "fixture" } }, { status: reply.http });
  }
  const parts =
    typeof reply === "string"
      ? [{ text: reply }]
      : reply.calls.map((call, i) => ({ functionCall: { ...call, id: "call-" + i }, thoughtSignature: "fixture" }));
  const data = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] };
  return stream
    ? new Response("data: " + JSON.stringify(data) + "\n\n", { headers: { "content-type": "text/event-stream" } })
    : Response.json(data);
}

type RawGenAIRequest = {
  contents?: Array<{
    role?: string;
    parts?: Array<{ text?: string; inlineData?: { mimeType?: string; data?: string } }>;
  }>;
  systemInstruction?: { parts?: Array<{ text?: string }> };
  tools?: unknown;
  toolConfig?: unknown;
  generationConfig?: {
    maxOutputTokens?: number;
    thinkingConfig?: {
      thinkingLevel?: string;
      includeThoughts?: boolean;
    };
  };
};

function isCommonsImageReviewRequest(url: URL, body: RawGenAIRequest): boolean {
  if (url.pathname.includes("streamGenerateContent")) return false;
  if (body.tools || body.toolConfig) return false;
  const sysText = (body.systemInstruction?.parts ?? [])
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("\n");
  if (!sysText.includes(COMMONS_REVIEW_SYSTEM_MARKER)) return false;
  if (body.generationConfig?.maxOutputTokens !== 1800) return false;
  if (body.generationConfig?.thinkingConfig?.includeThoughts !== false) return false;
  if (!Array.isArray(body.contents) || body.contents.length !== 1) return false;
  const parts = body.contents[0]?.parts ?? [];
  const hasOriginalsMarker = parts.some((p) => p.text === COMMONS_REVIEW_ORIGINAL_MARKER);
  const hasCandidateMarker = parts.some((p) => typeof p.text === "string" && /^候选ID=/.test(p.text));
  const inlineImageCount = parts.filter((p) => Boolean(p.inlineData?.data)).length;
  return hasOriginalsMarker && hasCandidateMarker && inlineImageCount >= 2;
}

export function classifyModelRequest(
  url: URL,
  body: RawGenAIRequest,
  currentAction: Step["action"],
): { role: ModelCallRole; purpose: ModelCallPurpose } {
  if (isCommonsImageReviewRequest(url, body)) {
    return { role: "auxiliary", purpose: "commons_image_review" };
  }
  return { role: "primary", purpose: currentAction };
}

export function expectedThinkingForPurpose(
  cfg: Config,
  purpose: ModelCallPurpose,
): HarnessThinkingLevel {
  if (purpose === "commons_image_review") {
    const spec = resolveModelSpec(cfg.model, { allowEnvOverrides: false });
    return spec.supportedThinkingLevels[0] ?? spec.thinkingLevel;
  }
  return cfg.thinking;
}

function parseUsageMetadata(meta: unknown): ModelRequestUsage | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const m = meta as {
    promptTokenCount?: unknown;
    candidatesTokenCount?: unknown;
    thoughtsTokenCount?: unknown;
    totalTokenCount?: unknown;
  };
  if (typeof m.totalTokenCount !== "number" || m.totalTokenCount <= 0) return undefined;
  const prompt_tokens = typeof m.promptTokenCount === "number" ? Math.max(0, m.promptTokenCount) : 0;
  const candidates_tokens = typeof m.candidatesTokenCount === "number" ? Math.max(0, m.candidatesTokenCount) : 0;
  const thoughts_tokens = typeof m.thoughtsTokenCount === "number" ? Math.max(0, m.thoughtsTokenCount) : 0;
  const total_tokens = Math.max(m.totalTokenCount, prompt_tokens + candidates_tokens + thoughts_tokens);
  return {
    prompt_tokens,
    candidates_tokens,
    thoughts_tokens,
    total_tokens,
    estimated: false,
  };
}

function parseUsageFromResponseText(text: string, isStream: boolean): ModelRequestUsage | undefined {
  if (!text.trim()) return undefined;
  if (!isStream) {
    try {
      const parsed = JSON.parse(text) as { usageMetadata?: unknown };
      return parseUsageMetadata(parsed.usageMetadata);
    } catch {
      return undefined;
    }
  }
  let latest: ModelRequestUsage | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as { usageMetadata?: unknown };
      const usage = parseUsageMetadata(parsed.usageMetadata);
      if (usage) latest = usage;
    } catch {
      // Ignore partial or non-JSON SSE lines.
    }
  }
  return latest;
}

function isTransientTransportError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  const cause = err && typeof err === "object" && "cause" in err ? (err as { cause?: { code?: string; message?: string } }).cause : undefined;
  const code = String(cause?.code ?? "").toUpperCase();
  return (
    msg.includes("fetch failed") ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EPIPE" ||
    code === "UND_ERR_SOCKET" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT"
  );
}

// Sequential CLI only. No interceptors are installed by the application.
export async function transport(
  c: Sample,
  mode: Mode,
  cfg: Config,
  t: Trial,
  run: (begin: (s: Step) => void) => Promise<void>,
) {
  const path = root + "/responses.json";
  const fixtures = mode !== "live" && existsSync(path) ? fixed.parse(json(path)) : {};
  const original = globalThis.fetch,
    key = process.env.GEMINI_API_KEY,
    mock = process.env.MOCK_MODE;
  let replies: Step["replies"],
    index = 0,
    currentAction: Step["action"] = c.steps[0]?.action ?? "identify";
  const pendingTelemetry: Promise<void>[] = [];
  clearINaturalistCache();
  clearWikipediaCache();
  clearArticleCache();
  clearCommonsCache();
  process.env.MOCK_MODE = "false";
  if (mode === "offline") process.env.GEMINI_API_KEY = "offline";
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init),
      url = new URL(req.url),
      host = url.hostname;
    if (url.protocol !== "https:") throw Error("HTTPS required");
    if (host === "generativelanguage.googleapis.com") {
      const rawBodyText = typeof init?.body === "string" ? init.body : await req.clone().text();
      const body = JSON.parse(rawBodyText) as RawGenAIRequest;
      const model = url.pathname.split("/models/").pop()?.split(":")[0] ?? "";
      const thinking = body.generationConfig?.thinkingConfig?.thinkingLevel;
      const { role, purpose } = classifyModelRequest(url, body, currentAction);
      const expectedThinking = expectedThinkingForPurpose(cfg, purpose);
      const record: ModelRequestRecord = {
        role,
        purpose,
        model,
        thinking,
        expectedThinking,
        hash: hash(rawBodyText),
      };
      t.modelRequests.push(record);
      if (model !== cfg.model || thinking !== expectedThinking) {
        t.issues.push("model-config");
        throw Error(
          `Unexpected model configuration for ${purpose}: got model=${model} thinking=${thinking ?? "unset"}, expected model=${cfg.model} thinking=${expectedThinking}`,
        );
      }
      const isStream = url.pathname.includes("streamGenerateContent");
      if (mode === "offline") {
        const reply = replies?.[index++];
        if (reply === undefined) {
          t.issues.push("missing-script");
          throw Error("Missing offline reply");
        }
        t.attempts++;
        if (typeof reply !== "string" && "http" in reply) t.faults++;
        const reqStart = Date.now();
        const res = scripted(reply, isStream);
        record.status = res.status;
        record.pacingMs = 0;
        record.latencyMs = Date.now() - reqStart;
        return res;
      }
      const paceStart = Date.now();
      let pacingMs = 0;
      try {
        await pace(cfg.intervalMs, req.signal);
      } finally {
        pacingMs = Date.now() - paceStart;
        t.waiting += pacingMs;
        record.pacingMs = pacingMs;
      }
      t.attempts++;
      const reqStart = Date.now();
      const sendOnce = () =>
        typeof init?.body === "string" ? original(input, init) : original(req.clone());
      let lastErr: unknown;
      for (let netAttempt = 0; netAttempt < 3; netAttempt++) {
        try {
          const res = await sendOnce();
          record.status = res.status;
          if (res.body) {
            const mirror = res.clone();
            const contentType = res.headers.get("content-type") ?? "";
            const streamResponse = isStream || contentType.includes("text/event-stream");
            pendingTelemetry.push(
              mirror
                .text()
                .then((text) => {
                  record.latencyMs = Date.now() - reqStart;
                  const usage = parseUsageFromResponseText(text, streamResponse);
                  if (usage) record.usage = usage;
                })
                .catch(() => {
                  record.latencyMs ??= Date.now() - reqStart;
                }),
            );
          } else {
            record.latencyMs = Date.now() - reqStart;
          }
          return res;
        } catch (err) {
          lastErr = err;
          if (netAttempt < 2 && isTransientTransportError(err, req.signal)) {
            await wait(2000 * (netAttempt + 1), undefined, { signal: req.signal });
            continue;
          }
          record.latencyMs = Date.now() - reqStart;
          throw err;
        }
      }
      record.latencyMs = Date.now() - reqStart;
      throw lastErr;
    }
    const k = host + url.pathname + url.search;
    t.requests.push(k);
    const fault = c.fault;
    if (fault === "timeout") {
      t.faults++;
      throw new DOMException("Synthetic timeout", "TimeoutError");
    }
    if (
      fault === "all503" ||
      (fault === "inat503" && host === "api.inaturalist.org") ||
      (fault === "commons503" && host === "commons.wikimedia.org") ||
      (fault === "wiki429" && host.endsWith(".wikipedia.org"))
    ) {
      t.faults++;
      return Response.json({}, { status: fault === "wiki429" ? 429 : 503 });
    }
    if (mode === "live") return original(req);
    const hit = fixtures[k];
    if (hit && fault !== "empty") return Response.json(hit.body, { status: hit.status });
    if (fault === "empty") t.faults++;
    else if (host === "commons.wikimedia.org") return Response.json({ query: { pages: [] } });
    else t.issues.push("unmapped:" + hash(k).slice(0, 10));
    if (host === "api.inaturalist.org") return Response.json({ results: [], total_results: 0 });
    if (host === "commons.wikimedia.org") return Response.json({ query: { pages: [] } });
    return Response.json({}, { status: 404 });
  };
  try {
    await run((s) => {
      currentAction = s.action;
      replies = s.replies;
      index = 0;
    });
  } finally {
    await Promise.allSettled(pendingTelemetry);
    globalThis.fetch = original;
    for (const [k, v] of Object.entries({ GEMINI_API_KEY: key, MOCK_MODE: mock })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearINaturalistCache();
    clearWikipediaCache();
    clearArticleCache();
    clearCommonsCache();
  }
}
