import type { AgentStreamEvent } from "./events";

export function wantsEventStream(request: Request): boolean {
  const accept = request.headers?.get("accept") ?? "";
  if (accept.toLowerCase().includes("text/event-stream")) {
    return true;
  }
  if (!request.url) return false;
  try {
    const url = new URL(request.url);
    return url.searchParams.get("stream") === "1";
  } catch {
    return false;
  }
}

export function encodeSseEvent(event: AgentStreamEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function createSseResponse(
  executor: (emit: (event: AgentStreamEvent) => void) => Promise<void>,
  signal?: AbortSignal,
): Response {
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // Ignore double-close on client disconnect
        }
      };

      const onAbort = () => safeClose();
      signal?.addEventListener("abort", onAbort, { once: true });

      const emit = (event: AgentStreamEvent) => {
        if (closed || signal?.aborted) return;
        try {
          controller.enqueue(encoder.encode(encodeSseEvent(event)));
        } catch {
          closed = true;
        }
      };

      try {
        await executor(emit);
      } finally {
        signal?.removeEventListener("abort", onAbort);
        safeClose();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

function parseSseBlock(rawBlock: string): AgentStreamEvent | null {
  const lines = rawBlock.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (dataLines.length === 0) return null;
  const payload = dataLines.join("\n").trim();
  if (!payload) return null;
  try {
    return JSON.parse(payload) as AgentStreamEvent;
  } catch {
    return null;
  }
}

/**
 * Consume a Typed SSE response stream safely across arbitrary chunk boundaries.
 */
export async function consumeAgentSseStream(
  response: Response,
  options: {
    onEvent: (event: AgentStreamEvent) => void;
    signal?: AbortSignal;
  },
): Promise<void> {
  if (!response.body) {
    throw new Error("响应体为空，无法读取实时事件流。");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const flushCompleteBlocks = () => {
    const pattern = /\r?\n\r?\n/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(buffer)) !== null) {
      const block = buffer.slice(lastIndex, match.index);
      lastIndex = match.index + match[0].length;
      const parsed = parseSseBlock(block);
      if (parsed) {
        options.onEvent(parsed);
      }
    }
    if (lastIndex > 0) {
      buffer = buffer.slice(lastIndex);
    }
  };

  try {
    while (true) {
      if (options.signal?.aborted) {
        await reader.cancel().catch(() => {});
        return;
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        buffer += decoder.decode(value, { stream: true });
        flushCompleteBlocks();
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const trailing = parseSseBlock(buffer);
      if (trailing) {
        options.onEvent(trailing);
      }
    }
  } finally {
    reader.releaseLock();
  }
}
