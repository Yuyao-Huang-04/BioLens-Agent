import { Converter } from "opencc-js";

let t2cnConverter: ((text: string) => string) | null = null;

function getConverter(): (text: string) => string {
  if (!t2cnConverter) {
    t2cnConverter = Converter({ from: "t", to: "cn" });
  }
  return t2cnConverter;
}

/**
 * Convert any Traditional Chinese characters into Simplified Chinese (zh-CN).
 * Never throws; falls back to original input on unexpected errors.
 */
export function toSimplifiedChinese(input: string): string {
  if (!input || !input.trim()) return input;
  try {
    return getConverter()(input);
  } catch {
    return input;
  }
}
