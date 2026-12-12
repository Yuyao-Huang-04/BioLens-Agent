import type { PipelineTraceStep } from "@/lib/schema";

const MODEL_STEPS = new Set([
  "skill_decide",
  "gemma_identify",
  "gemma_chat",
  "wikipedia_decide",
]);

export function ThinkingDuration({ trace }: { trace: PipelineTraceStep[] }) {
  const calls = trace.filter((step) =>
    MODEL_STEPS.has(step.step) && step.status !== "skipped" &&
    Number.isFinite(step.duration_ms) && step.duration_ms >= 0,
  );
  if (calls.length === 0) return null;

  const seconds = calls.reduce((total, step) => total + step.duration_ms, 0) / 1000;

  return (
    <span
      title="累计模型响应耗时，包含思考、生成及网络等待，不含查库耗时。"
      className="shrink-0 whitespace-nowrap text-[11px] font-normal tabular-nums text-[#8C968E]"
    >
      思考用时 {seconds.toFixed(1)} 秒
    </span>
  );
}
