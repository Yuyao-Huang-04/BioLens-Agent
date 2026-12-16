import { POST as identify } from "../app/api/identify/route";
import { POST as chat } from "../app/api/chat/route";
import { consumeAgentSseStream } from "../lib/harness/sse";
import { trialScope } from "../lib/harness/trial-scope";
import type { ChatMessage } from "../lib/schema";
import { controls } from "./experiment";
import { photoWithInfo, prepareSampleImages } from "./dataset";
import type { EvalImageInfo, EvalImageOptions } from "./images";
import { transport } from "./transport";
import type { Config, Mode, Variant } from "./config";
import type { Sample, Trial, Turn } from "./schema";

export async function execute(
  c: Sample,
  mode: Mode,
  v: Variant,
  cfg: Config,
  imageOpts?: EvalImageOptions,
) {
  await prepareSampleImages([c], imageOpts);
  const recordedImages = new Map<string, EvalImageInfo>();
  const t: Trial = {
    turns: [],
    attempts: 0,
    requests: [],
    waiting: 0,
    elapsed: 0,
    faults: 0,
    issues: [],
    modelRequests: [],
    images: [],
  };
  const messages: ChatMessage[] = [...c.history];
  const start = Date.now();
  let context: Record<string, unknown> | undefined,
    previous: Record<string, unknown> | undefined;
  await transport(c, mode, cfg, t, async (begin) => {
    for (const s of c.steps) {
      begin(s);
      const turn: Turn = { action: s.action, spans: [], drafts: [], published: [], elapsed: 0 };
      t.turns.push(turn);
      const images = s.images.map((name) => {
        const loaded = photoWithInfo(name, imageOpts);
        if (!recordedImages.has(loaded.info.name)) {
          recordedImages.set(loaded.info.name, loaded.info);
        }
        return { mimeType: loaded.mimeType, data: loaded.data };
      });
      if (!images.length && s.action === "identify" && mode === "offline") {
        images.push({ mimeType: "image/png", data: "iVBORw0KGgo=" });
      }
      if (s.action === "chat") {
        messages.push({ role: "user", content: s.question, ...(images.length ? { images } : {}) });
      }
      const input =
        s.action === "chat"
          ? { messages, identificationContext: context }
          : { images, userNote: s.question, previousAnalysis: previous };
      const req = new Request("http://localhost/api/" + s.action, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ ...input, model: cfg.model, thinkingLevel: cfg.thinking }),
        signal: AbortSignal.timeout(125000),
      });
      const tick = Date.now();
      try {
        await trialScope.run(
          controls(
            v,
            (d) => turn.drafts.push({ ...d, elapsed: Date.now() - tick }),
            c.compactAt,
          ),
          async () => {
            const res = await (s.action === "chat" ? chat : identify)(req);
            if (!res.ok) {
              turn.error = "HTTP_" + res.status;
              return;
            }
            await consumeAgentSseStream(res, {
              onEvent: (e) => {
                if (e.type === "answer_delta" && e.delta) {
                  turn.firstMs ??= Date.now() - tick;
                  if (!turn.published.includes(e.round)) turn.published.push(e.round);
                }
                if (e.type === "span") turn.spans.push(e.span);
                if (e.type === "error") turn.error = e.code;
                if (e.type === "final_result") {
                  const data = { ...e.data };
                  turn.spans = data.trace_spans ?? turn.spans;
                  turn.output = {
                    reply_markdown: data.reply_markdown,
                    active_skills: data.active_skills,
                    usage: data.usage,
                    cumulative_usage: data.cumulative_usage,
                    model: data.model,
                    thinking_level: data.thinking_level,
                    ...("status" in data
                      ? {
                          status: data.status,
                          identification: data.identification,
                          clarification_questions: data.clarification_questions,
                        }
                      : {}),
                  };
                }
              },
            });
          },
        );
      } catch (e) {
        turn.error = e instanceof Error ? e.name : "exception";
      }
      turn.elapsed = Date.now() - tick;
      const out = turn.output;
      if (!out || turn.error) {
        turn.error ??= "no-output";
        break;
      }
      if (s.action === "chat") messages.push({ role: "assistant", content: out.reply_markdown });
      else {
        const id = out.identification;
        context = {
          status: out.status,
          identification: id,
          images,
          reply_markdown: out.reply_markdown.slice(0, 16000),
        };
        previous = {
          common_name: id?.common_name,
          scientific_name: id?.scientific_name,
          category: id?.category,
          confidence: id?.confidence,
          summary: out.reply_markdown.slice(0, 1200),
          clarification_questions: out.clarification_questions,
        };
      }
    }
  });
  t.images = [...recordedImages.values()];
  t.elapsed = Date.now() - start;
  return t;
}
