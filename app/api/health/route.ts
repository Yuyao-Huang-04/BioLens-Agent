import { NextResponse } from "next/server";
import { getActiveModelSpec, getSelectableModels } from "@/lib/model-spec";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const mockMode = process.env.MOCK_MODE === "true";
  const apiKeyConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
  const spec = getActiveModelSpec();

  return NextResponse.json({
    ok: true,
    model: spec.id,
    displayName: spec.displayName,
    contextWindow: spec.contextWindow,
    thinkingLevel: spec.thinkingLevel,
    supportedThinkingLevels: spec.supportedThinkingLevels,
    pricing: spec.pricing,
    models: getSelectableModels(),
    mockMode,
    apiKeyConfigured,
  });
}
