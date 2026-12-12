import { createAbortedError, GenAIServiceError } from "./model-client";
import { getToolProfile } from "./policy";
import type { ToolProfileName } from "./types";

export function createRunBudgetError(): GenAIServiceError {
  return new GenAIServiceError(504, "RUN_BUDGET_EXCEEDED", "请求已超出总耗时预算，已停止处理，请稍后重试。");
}

/** Race uncooperative dependencies, while still passing the signal to stop actual work. */
export async function abortable<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  const reason = () => signal.reason instanceof GenAIServiceError ? signal.reason : createAbortedError();
  if (signal.aborted) throw reason();
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(reason());
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([cancelled, task()]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** All stages use one absolute deadline, including time spent receiving the body.
 * The SSE writer listens only to the original client signal so it can still send a 504 event.
 */
export class RequestBudget {
  readonly startedAt = Date.now();
  readonly deadline: number;
  constructor(profile: ToolProfileName, readonly client: AbortSignal) {
    this.deadline = this.startedAt + getToolProfile(profile).maxWallTimeMs;
  }

  check() {
    if (this.client.aborted) throw createAbortedError();
    if (Date.now() >= this.deadline) throw createRunBudgetError();
  }

  async run<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.check();
    const controller = new AbortController();
    const signal = AbortSignal.any([this.client, controller.signal]);
    const timer = setTimeout(() => controller.abort(createRunBudgetError()), this.deadline - Date.now());
    try {
      const value = await abortable(signal, () => task(signal));
      this.check();
      return value;
    } finally {
      clearTimeout(timer);
    }
  }
}
