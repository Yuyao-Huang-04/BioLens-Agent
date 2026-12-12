import { POST as identify } from "../app/api/identify/route";
import { POST as chat } from "../app/api/chat/route";
import { consumeAgentSseStream } from "../lib/harness/sse";
import { extractStreamingIdentifyPreview } from "../lib/harness/partial-identify";
import { experimentScope } from "../lib/harness/experiment";
import { resolveModelSpec } from "../lib/model-spec";
import { imageFor } from "./dataset";
import { withTransport } from "./transport";
import { configuration, type EvalCase, type Mode, type Trial, type Variant } from "./schema";

export async function executeTrial(c: EvalCase, mode: Mode, variant: Variant, model?: string): Promise<Trial> {
  if (mode !== "offline" && (c.offlineOnly || !process.env.GEMINI_API_KEY?.trim()))
    throw Error("真实模型需要可用的样本和 API Key");
  const spec = resolveModelSpec(model);
  const body = {
    model: spec.id,
    thinkingLevel: spec.thinkingLevel,
    ...(c.messages
      ? {
          messages: c.messages.map((m, i) =>
            c.image && i === c.messages!.length - 1 ? { ...m, images: [imageFor(c)] } : m,
          ),
        }
      : { images: [imageFor(c)], userNote: c.note }),
  };
  const req = new Request("http://localhost/api/" + (c.messages ? "chat" : "identify"), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(125000),
  });
  const t: Trial = {
    spans: [],
    snapshots: [],
    requests: [],
    published: [],
    modelCalls: 0,
    promptHashes: [],
    latency: 0,
    unexpected: [],
  };
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  try {
    await withTransport(c, mode, t, () =>
      experimentScope.run(
        {
          ...configuration(variant),
          compactAt: c.compactAt,
          onAnswer: (turn) => t.snapshots.push({ ...structuredClone(turn), elapsedMs: elapsed() }),
        },
        async () => {
          const res = await (c.messages ? chat : identify)(req);
          if (!res.ok) {
            t.error = (await res.json()).code ?? "HTTP_" + res.status;
            return;
          }
          let prefix = "";
          await consumeAgentSseStream(res, {
            onEvent: (e) => {
              if (e.type === "answer_delta" && e.delta) {
                t.first ??= elapsed();
                if (t.visible === undefined) {
                  prefix += e.delta;
                  if (c.messages ? prefix.trim() : extractStreamingIdentifyPreview(prefix)?.hasVisibleBody)
                    t.visible = elapsed();
                }
                if (!t.published.includes(e.round)) t.published.push(e.round);
              }
              if (e.type === "span") t.spans.push(e.span);
              if (e.type === "error") t.error = e.code;
              if (e.type === "final_result") {
                if (e.data.reply_markdown) t.visible ??= elapsed();
                const { thinking_summary: omitted, ...data } = e.data;
                void omitted;
                t.output = data;
                t.spans = data.trace_spans ?? t.spans;
              }
            },
          });
          if (!t.output && !t.error) t.error = "INCOMPLETE_STREAM";
        },
      ),
    );
  } catch (err) {
    t.error = err instanceof Error ? err.name : "RUNNER_ERROR";
  }
  t.latency = elapsed();
  return t;
}
