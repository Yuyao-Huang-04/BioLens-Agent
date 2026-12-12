import { get, update } from "idb-keyval";
import type { ChatMessage, FieldGuideEntry } from "./schema";
import { formatTaxonomySummary } from "./taxonomy";

const STORAGE_KEY = "biolens_field_guide_v1";
export const MAX_FIELD_GUIDE_ENTRIES = 100;

let memoryFallback: FieldGuideEntry[] = [];
let memoryFallbackAuthoritative = false;
let lastStorageError: string | null = null;
let mutationQueue: Promise<unknown> = Promise.resolve();

function hasIndexedDb(): boolean {
  return typeof indexedDB !== "undefined";
}

function toTimestamp(iso: string): number {
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function sortEntriesByUpdatedAt(entries: FieldGuideEntry[]): FieldGuideEntry[] {
  return [...entries].sort(
    (a, b) => toTimestamp(b.updatedAt) - toTimestamp(a.updatedAt),
  );
}

function capAndSortEntries(entries: FieldGuideEntry[]): FieldGuideEntry[] {
  return sortEntriesByUpdatedAt(entries).slice(0, MAX_FIELD_GUIDE_ENTRIES);
}

function classifyStorageError(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (
    name === "QuotaExceededError" ||
    /quota|storage full|disk full/i.test(msg)
  ) {
    return "浏览器本地存储空间已满，当前改动仅暂存于本次会话中；建议删除部分旧图鉴记录后再保存。";
  }
  return "浏览器本地存储写入受限（可能处于无痕或受限模式），当前改动仅暂存于本次会话中。";
}

export function getLastFieldGuideStorageError(): string | null {
  return lastStorageError;
}

export function clearFieldGuideStorageError(): void {
  lastStorageError = null;
}

async function readAllEntries(): Promise<FieldGuideEntry[]> {
  // Never let a stale pre-quota IndexedDB snapshot overwrite newer in-memory state.
  if (memoryFallbackAuthoritative || !hasIndexedDb()) {
    return memoryFallback;
  }
  try {
    const stored = await get<FieldGuideEntry[]>(STORAGE_KEY);
    if (Array.isArray(stored)) {
      memoryFallback = stored;
      return stored;
    }
    return memoryFallback;
  } catch {
    return memoryFallback;
  }
}

function enqueueMutation(
  mutator: (current: FieldGuideEntry[]) => FieldGuideEntry[],
): Promise<FieldGuideEntry[]> {
  const run = async (): Promise<FieldGuideEntry[]> => {
    if (!hasIndexedDb()) {
      const next = capAndSortEntries(mutator(memoryFallback));
      memoryFallback = next;
      return next;
    }

    let computed: FieldGuideEntry[] | null = null;
    try {
      await update<FieldGuideEntry[]>(STORAGE_KEY, (stored) => {
        const base =
          !memoryFallbackAuthoritative && Array.isArray(stored)
            ? stored
            : memoryFallback;
        computed = capAndSortEntries(mutator(base));
        return computed;
      });
      const persisted = computed ?? capAndSortEntries(mutator(memoryFallback));
      memoryFallback = persisted;
      memoryFallbackAuthoritative = false;
      lastStorageError = null;
      return persisted;
    } catch (err) {
      const fallbackNext =
        computed ?? capAndSortEntries(mutator(memoryFallback));
      memoryFallback = fallbackNext;
      memoryFallbackAuthoritative = true;
      lastStorageError = classifyStorageError(err);
      return fallbackNext;
    }
  };

  const nextTask = mutationQueue.then(run, run);
  mutationQueue = nextTask.catch(() => {});
  return nextTask;
}

export async function listFieldGuideEntries(): Promise<FieldGuideEntry[]> {
  await mutationQueue;
  const entries = await readAllEntries();
  return sortEntriesByUpdatedAt(entries);
}

export async function saveFieldGuideEntry(
  entry: FieldGuideEntry,
): Promise<FieldGuideEntry[]> {
  return enqueueMutation((entries) => {
    const filtered = entries.filter((item) => item.id !== entry.id);
    return [entry, ...filtered];
  });
}

export async function updateFieldGuideEntryChat(
  id: string,
  chatHistory: ChatMessage[],
): Promise<FieldGuideEntry[]> {
  return enqueueMutation((entries) =>
    entries.map((item) =>
      item.id === id
        ? { ...item, chatHistory, updatedAt: new Date().toISOString() }
        : item,
    ),
  );
}

export async function toggleFavoriteFieldGuideEntry(
  id: string,
): Promise<FieldGuideEntry[]> {
  return enqueueMutation((entries) =>
    entries.map((item) =>
      item.id === id
        ? {
            ...item,
            favorite: !item.favorite,
            updatedAt: new Date().toISOString(),
          }
        : item,
    ),
  );
}

export async function deleteFieldGuideEntry(
  id: string,
): Promise<FieldGuideEntry[]> {
  return enqueueMutation((entries) =>
    entries.filter((item) => item.id !== id),
  );
}

export function exportFieldGuideMarkdown(entry: FieldGuideEntry): string {
  const id = entry.result.identification;
  const title = id?.common_name ?? "自然生物识别记录";
  const sci = id?.scientific_name ? ` (*${id.scientific_name}*)` : "";
  const createdDate = new Date(entry.createdAt);
  const formattedCreatedAt = Number.isNaN(createdDate.getTime())
    ? entry.createdAt
    : createdDate.toLocaleString("zh-CN");
  const lines: string[] = [
    `# BioLens 自然观察图鉴：${title}${sci}`,
    "",
    `- **记录时间**：${formattedCreatedAt}`,
  ];

  if (entry.context?.capturedAt) {
    const d = new Date(entry.context.capturedAt);
    lines.push(
      `- **拍摄时间**：${Number.isNaN(d.getTime()) ? entry.context.capturedAt : d.toLocaleString("zh-CN")}`,
    );
  }
  if (entry.context?.locationName) {
    lines.push(`- **观测地点**：${entry.context.locationName}`);
  }
  if (
    typeof entry.context?.lat === "number" &&
    typeof entry.context?.lng === "number"
  ) {
    lines.push(
      `- **地理坐标**：${entry.context.lat.toFixed(4)}, ${entry.context.lng.toFixed(4)}`,
    );
  }
  if (id) {
    lines.push(
      `- **分类学**：${formatTaxonomySummary(id.taxonomy)}`,
      `- **模型置信度**：${Math.round(id.confidence * 100)}%`,
      ...(id.risk_notes?.trim() ? [`- **具体注意事项**：${id.risk_notes.trim()}`] : []),
    );
    if (id.verification.source === "inaturalist") {
      lines.push(
        `- **iNaturalist 核验**：Taxon #${id.verification.taxon_id ?? ""}${
          id.verification.conservation_status &&
          !id.plant_profile &&
          !id.animal_tags &&
          !id.insect_tags &&
          !id.fungi_tags
            ? ` · ${id.verification.conservation_status}`
            : ""
        }`,
      );
    }
  }

  lines.push("", "## 识别分析与特征", "", entry.result.reply_markdown);

  if (entry.chatHistory.length > 0) {
    lines.push("", "## 专家追问记录");
    for (const msg of entry.chatHistory) {
      lines.push(
        "",
        `### ${msg.role === "user" ? "观测者提问" : "BioLens 专家答复"}`,
        "",
        ...(msg.images?.length
          ? [`> （附带 ${msg.images.length} 张照片）`, ""]
          : []),
        ...(msg.content.trim() ? [msg.content] : []),
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}
