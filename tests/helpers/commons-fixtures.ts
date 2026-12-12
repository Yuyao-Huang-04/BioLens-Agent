import type { Part } from "@google/genai";

export const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
export const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
export const imageBytes = () => new Response(Buffer.from(PNG_BASE64, "base64"), { headers: { "Content-Type": "image/png" } });
export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
export function photoUrl(subject: string, n: number) {
  return `https://upload.wikimedia.org/wikipedia/commons/a/ab/${subject.replace(/ /g, "_")}_${n}.jpg`;
}
export function commonsBody(subject: string, numbers = [1, 2, 3, 4, 5, 6]) {
  return { batchcomplete: true, query: { pages: numbers.map(n => ({ title: `File:${subject} ${n}.jpg`, index: n,
    imageinfo: [{ url: photoUrl(subject, n), descriptionurl: `https://commons.wikimedia.org/wiki/File:${subject.replace(/ /g, "_")}_${n}.jpg`,
      mime: "image/jpeg", width: 1000, height: 800, extmetadata: { Artist: { value: "Fixture photographer" },
        LicenseShortName: { value: "CC BY-SA 4.0" }, LicenseUrl: { value: "https://creativecommons.org/licenses/by-sa/4.0/" } } }],
  })) } };
}
export type ModelRequest = { contents: Array<{ role?: string; parts: Part[] }>; systemInstruction?: { parts: Part[] } };
export const isReview = (request: ModelRequest) => request.systemInstruction?.parts.some(part => part.text?.includes("参考照片审核员"));
export function reviewAnswer(request: ModelRequest, verdict: "suitable" | "unsuitable" | "uncertain" = "suitable") {
  return { decisions: request.contents.flatMap(content => content.parts).flatMap(part => {
    const id = part.text?.match(/^候选ID=([^；]+)/)?.[1];
    return id ? [{ id, verdict, reason: "已根据原图和候选图实际内容比较。" }] : [];
  }), retry_queries: [] };
}
export function modelResponse(parts: Part[]) {
  return { candidates: [{ finishReason: "STOP", content: { role: "model", parts } }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 } };
}
