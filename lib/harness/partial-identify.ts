import { cleanLatexNotation } from "../text-sanitize";

const UNFINISHED = Symbol("unfinished");

type StringParseResult = {
  value: string;
  terminated: boolean;
};

/**
 * Recursive-descent parser for incomplete/streaming JSON prefixes.
 * - Ignores unfinished object keys so partial key names never leak.
 * - Preserves unfinished string values character-by-character so UI renders
 *   live streaming text without exposing raw JSON syntax.
 */
export function parsePartialJsonObject(
  raw: string,
  completedPaths?: Set<string>,
): Record<string, unknown> | null {
  const start = raw.indexOf("{");
  if (start === -1) return null;

  let i = start;
  const len = raw.length;

  const skipWs = () => {
    while (i < len) {
      const ch = raw[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i += 1;
      } else {
        break;
      }
    }
  };

  const parseString = (): StringParseResult => {
    // Assumes raw[i] === '"'
    i += 1;
    let out = "";
    while (i < len) {
      const ch = raw[i];
      if (ch === '"') {
        i += 1;
        return { value: out, terminated: true };
      }
      if (ch === "\\") {
        if (i + 1 >= len) {
          // Incomplete escape at end of stream; wait for next chunk.
          i = len;
          return { value: out, terminated: false };
        }
        const esc = raw[i + 1];
        switch (esc) {
          case '"':
            out += '"';
            i += 2;
            break;
          case "\\":
            out += "\\";
            i += 2;
            break;
          case "/":
            out += "/";
            i += 2;
            break;
          case "b":
            out += "\b";
            i += 2;
            break;
          case "f":
            out += "\f";
            i += 2;
            break;
          case "n":
            out += "\n";
            i += 2;
            break;
          case "r":
            out += "\r";
            i += 2;
            break;
          case "t":
            out += "\t";
            i += 2;
            break;
          case "u": {
            const hex = raw.slice(i + 2, i + 6);
            if (hex.length < 4) {
              i = len;
              return { value: out, terminated: false };
            }
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              out += String.fromCharCode(parseInt(hex, 16));
              i += 6;
            } else {
              out += esc;
              i += 2;
            }
            break;
          }
          default:
            out += esc;
            i += 2;
            break;
        }
        continue;
      }
      out += ch;
      i += 1;
    }
    return { value: out, terminated: false };
  };

  const parseValue = (path: string[]): unknown => {
    skipWs();
    if (i >= len) return UNFINISHED;
    const ch = raw[i];
    if (ch === "{") return parseObject(path);
    if (ch === "[") return parseArray(path);
    if (ch === '"') return parseString().value;
    if (ch === "t") {
      if (raw.startsWith("true", i)) {
        i += 4;
        return true;
      }
      i = len;
      return UNFINISHED;
    }
    if (ch === "f") {
      if (raw.startsWith("false", i)) {
        i += 5;
        return false;
      }
      i = len;
      return UNFINISHED;
    }
    if (ch === "n") {
      if (raw.startsWith("null", i)) {
        i += 4;
        return null;
      }
      i = len;
      return UNFINISHED;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const rest = raw.slice(i);
      const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
      if (!match) {
        i = len;
        return UNFINISHED;
      }
      const token = match[0];
      // If token touches EOF and ends right after '-' or '.' or 'e', treat as unfinished
      if (i + token.length >= len && /[-.eE+]$/.test(rest)) {
        i = len;
        return UNFINISHED;
      }
      i += token.length;
      const num = Number(token);
      return Number.isFinite(num) ? num : UNFINISHED;
    }
    return UNFINISHED;
  };

  const parseObject = (path: string[]): Record<string, unknown> => {
    // Assumes raw[i] === '{'
    i += 1;
    const obj: Record<string, unknown> = {};
    while (i < len) {
      skipWs();
      if (i >= len) break;
      if (raw[i] === "}") {
        i += 1;
        break;
      }
      if (raw[i] !== '"') break;
      const key = parseString();
      if (!key.terminated) break;
      skipWs();
      if (i >= len || raw[i] !== ":") break;
      i += 1;
      const valuePath = [...path, key.value];
      const val = parseValue(valuePath);
      if (val !== UNFINISHED) {
        obj[key.value] = val;
      }
      skipWs();
      if (val !== UNFINISHED && (raw[i] === "," || raw[i] === "}")) completedPaths?.add(valuePath.join("."));
      if (i >= len) break;
      if (raw[i] === ",") {
        i += 1;
        continue;
      }
      if (raw[i] === "}") {
        i += 1;
        break;
      }
      break;
    }
    return obj;
  };

  const parseArray = (path: string[]): unknown[] => {
    // Assumes raw[i] === '['
    i += 1;
    const arr: unknown[] = [];
    while (i < len) {
      skipWs();
      if (i >= len) break;
      if (raw[i] === "]") {
        i += 1;
        break;
      }
      const val = parseValue([...path, String(arr.length)]);
      if (val !== UNFINISHED) {
        arr.push(val);
      }
      skipWs();
      if (i >= len) break;
      if (raw[i] === ",") {
        i += 1;
        continue;
      }
      if (raw[i] === "]") {
        i += 1;
        break;
      }
      break;
    }
    return arr;
  };

  return parseObject([]);
}

export type StreamingIdentifySection = {
  title: string;
  paragraph: string;
  points: string[];
};

export type StreamingIdentifyPreview = {
  status?: "identified" | "needs_more_info" | "not_organism";
  category?: string;
  commonName?: string;
  scientificName?: string;
  confidence?: number;
  tags: Array<{ label: string; value: string }>;
  appearance?: string;
  sections: StreamingIdentifySection[];
  funFact?: string;
  replyMarkdown?: string;
  clarificationQuestions: string[];
  hasStructuredBody: boolean;
  hasVisibleBody: boolean;
};

const FORBIDDEN_STREAM_TAG =
  /学名|拉丁|保护|濒危|三有|IUCN|可食|食用|毒|安全|风险/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? cleanLatexNotation(value).trim() : "";
}

function extractTags(rawTags: unknown): Array<{ label: string; value: string }> {
  if (!Array.isArray(rawTags)) return [];
  const tags: Array<{ label: string; value: string }> = [];
  for (const item of rawTags.slice(0, 6)) {
    const rec = asRecord(item);
    if (!rec) continue;
    const label = cleanText(rec.label).replace(/[：:]$/, "");
    const value = cleanText(rec.value);
    if (!label || !value || FORBIDDEN_STREAM_TAG.test(label)) continue;
    if (!tags.some((t) => t.label === label)) {
      tags.push({ label, value });
    }
    if (tags.length === 4) break;
  }
  return tags;
}

function extractSections(rawSections: unknown): StreamingIdentifySection[] {
  if (!Array.isArray(rawSections)) return [];
  const sections: StreamingIdentifySection[] = [];
  for (const item of rawSections.slice(0, 3)) {
    const rec = asRecord(item);
    if (!rec) continue;
    const title = cleanText(rec.title);
    const paragraph = cleanText(rec.paragraph);
    const points = Array.isArray(rec.points)
      ? rec.points.map(cleanText).filter(Boolean)
      : [];
    if (!title && !paragraph && points.length === 0) continue;
    sections.push({
      title: title || "正在生成栏目…",
      paragraph,
      points,
    });
  }
  return sections;
}

/**
 * Extract human-readable structured monograph fields progressively from a streaming
 * `/api/identify` JSON text buffer so the UI streams body copy smoothly without
 * ever showing raw JSON braces.
 */
export function extractStreamingIdentifyPreview(
  rawText: string,
): StreamingIdentifyPreview | null {
  const parsed = parsePartialJsonObject(rawText);
  if (!parsed) return null;

  const statusRaw = parsed.status;
  const status =
    statusRaw === "identified" ||
    statusRaw === "needs_more_info" ||
    statusRaw === "not_organism"
      ? statusRaw
      : undefined;

  const replyMarkdown = cleanText(parsed.reply_markdown) || undefined;
  const clarificationQuestions = Array.isArray(parsed.clarification_questions)
    ? parsed.clarification_questions.map(cleanText).filter(Boolean).slice(0, 3)
    : [];

  const id = asRecord(parsed.identification);
  const category = cleanText(id?.category) || undefined;
  const commonName = cleanText(id?.common_name) || undefined;
  const scientificName = cleanText(id?.scientific_name) || undefined;
  const confidenceRaw = id?.confidence;
  const confidence =
    typeof confidenceRaw === "number" && Number.isFinite(confidenceRaw)
      ? Math.min(1, Math.max(0, confidenceRaw))
      : undefined;

  const plantProfile = asRecord(id?.plant_profile);
  const animalProfile = asRecord(id?.animal_profile);
  const insectProfile = asRecord(id?.insect_profile);
  const fungiProfile = asRecord(id?.fungi_profile);
  const activeProfile =
    plantProfile ?? animalProfile ?? insectProfile ?? fungiProfile;

  const tags = extractTags(
    plantProfile?.tags ??
      id?.animal_tags ??
      id?.insect_tags ??
      id?.fungi_tags,
  );

  const appearance =
    cleanText(
      plantProfile?.appearance ??
        id?.animal_appearance ??
        id?.insect_appearance ??
        id?.fungi_appearance,
    ) || undefined;

  const sections = extractSections(activeProfile?.sections);
  const funFact = cleanText(activeProfile?.fun_fact) || undefined;

  const hasStructuredBody = Boolean(
    appearance || sections.length > 0 || funFact || tags.length > 0,
  );
  const hasVisibleBody = Boolean(
    commonName ||
      replyMarkdown ||
      hasStructuredBody ||
      clarificationQuestions.length > 0,
  );

  return {
    status,
    category,
    commonName,
    scientificName,
    confidence,
    tags,
    appearance,
    sections,
    funFact,
    replyMarkdown,
    clarificationQuestions,
    hasStructuredBody,
    hasVisibleBody,
  };
}
