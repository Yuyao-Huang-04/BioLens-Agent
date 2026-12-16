import {
  ESTIMATED_IMAGE_TOKENS,
  estimateTextTokens,
} from "../context-window";
import type { ChatMessage } from "../schema";

export const CONTEXT_COMPACTION_TRIGGER_RATIO = 0.7;
export const CONTEXT_COMPACTION_TARGET_RATIO = 0.5;
export const DEFAULT_PROTECTED_RECENT_MESSAGES = 6;

const SAFETY_OR_FACT_PATTERN =
  /(?:毒|不可食用|入药|严禁|误食|宠物医院|催吐|国家[一二12]级|三有动物|濒危|极危|易危|近危|IUCN|保护名录|改判|置信度|学名)/;

const USER_ANCHOR_PATTERN =
  /(?:编号|记录号|档案号|标本号|样本号|单号|代号|代码|标签|记住|记下|帮我记|务必保留|拍摄日期|拍摄时间|地点|位置|海拔|坐标|经度|纬度|生境|过敏|孕妇|儿童|家有|宠物|\bID\b|\bNo\.?\s*#?\d|\b[A-Z]{2,}[_-][A-Z0-9_-]{2,}\b)/i;

const STRUCTURED_ID_PATTERN =
  /(?:\b[A-Z]{2,}[_-][A-Z0-9_-]{2,}\b|(?:编号|记录号|档案号|标本号|样本号|单号|代号)\s*[：:是]?\s*[A-Za-z0-9_-]{3,})/;

export type ContextCompactionOptions = {
  messages: ChatMessage[];
  contextWindow: number;
  /** Non-history token overhead (system prompt, tool schemas, specimen brief & specimen images). */
  reservedTokens?: number;
  /** Fraction of contextWindow that triggers automatic compaction (default 0.7). */
  triggerRatio?: number;
  /** Target utilization fraction after compaction (default 0.5). */
  targetRatio?: number;
  /** Maximum number of most recent messages preserved verbatim (default 6). */
  keepRecentMessages?: number;
  /** Optional explicit token ceiling overriding contextWindow * triggerRatio (useful in tests/custom budgets). */
  maxInputTokensOverride?: number;
};

export type ContextCompactionResult = {
  compacted: boolean;
  messages: ChatMessage[];
  summaryBlock?: string;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  savedTokens: number;
  compactedMessageCount: number;
  keptRecentCount: number;
  droppedImageCount: number;
  triggerTokens: number;
  targetTokens: number;
  contextWindow: number;
};

export function estimateChatMessageTokens(msg: ChatMessage): number {
  return (
    estimateTextTokens(msg.content) +
    (msg.images?.length ?? 0) * ESTIMATED_IMAGE_TOKENS
  );
}

function compactWhitespace(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " [代码块] ")
    .replace(/[#>*_`]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateExcerpt(text: string, maxChars: number): string {
  const cleaned = compactWhitespace(text);
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(12, maxChars - 1)).trimEnd()}…`;
}

function extractPriorityFacts(messages: ChatMessage[]): string[] {
  const facts: string[] = [];
  const seen = new Set<string>();

  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    const segments = msg.content
      .split(/[。！？\n]+/)
      .map((s) => compactWhitespace(s))
      .filter((s) => s.length >= 6 && SAFETY_OR_FACT_PATTERN.test(s));

    for (const seg of segments) {
      const clipped = truncateExcerpt(seg, 110);
      const key = clipped.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        facts.push(clipped);
      }
      if (facts.length >= 6) return facts;
    }
  }
  return facts;
}

function extractUserAnchors(messages: ChatMessage[]): string[] {
  const anchors: string[] = [];
  const seen = new Set<string>();

  const pushIfNew = (seg: string) => {
    const clipped = truncateExcerpt(seg, 110);
    const key = clipped.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      anchors.push(clipped);
    }
  };

  // First pass: capture explicit user-declared identifiers, metadata, constraints, or memory requests.
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const segments = msg.content
      .split(/[。！？\n]+/)
      .map((s) => compactWhitespace(s))
      .filter((s) => s.length >= 4 && USER_ANCHOR_PATTERN.test(s));

    for (const seg of segments) {
      pushIfNew(seg);
      if (anchors.length >= 4) return anchors;
    }
  }

  // Second pass: capture structured identifiers confirmed by the assistant if not already covered.
  const combinedLower = anchors.join(" ").toLowerCase();
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    const segments = msg.content
      .split(/[。！？\n]+/)
      .map((s) => compactWhitespace(s))
      .filter((s) => s.length >= 4 && STRUCTURED_ID_PATTERN.test(s));

    for (const seg of segments) {
      const codeMatch = seg.match(/\b[A-Z]{2,}[_-][A-Z0-9_-]{2,}\b/);
      if (codeMatch && combinedLower.includes(codeMatch[0].toLowerCase())) {
        continue;
      }
      pushIfNew(seg);
      if (anchors.length >= 4) return anchors;
    }
  }

  return anchors;
}

function buildStructuredSummary(
  olderMessages: ChatMessage[],
  maxSummaryChars: number,
): { summaryBlock: string; droppedImageCount: number } {
  let droppedImageCount = 0;
  for (const msg of olderMessages) {
    droppedImageCount += msg.images?.length ?? 0;
  }

  const header = `【早期对话自动摘要（已触发 Token 阈值压缩，共折叠 ${olderMessages.length} 条早期消息${droppedImageCount > 0 ? `，含 ${droppedImageCount} 张历史照片` : ""}）】`;
  const lines: string[] = [header];

  const userAnchors = extractUserAnchors(olderMessages);
  if (userAnchors.length > 0) {
    lines.push(`- 用户声明与关键记录：${userAnchors.join("；")}`);
  }

  const priorityFacts = extractPriorityFacts(olderMessages);
  if (priorityFacts.length > 0) {
    lines.push(`- 关键安全与核验结论：${priorityFacts.join("；")}`);
  }

  const exchangeLines: string[] = [];
  let turnIndex = 0;
  for (let i = 0; i < olderMessages.length; i += 1) {
    const msg = olderMessages[i];
    if (msg.role === "user") {
      turnIndex += 1;
      const imgNote = msg.images?.length ? `[附${msg.images.length}图] ` : "";
      const q = truncateExcerpt(msg.content || "上传照片追问", 72);
      const next = olderMessages[i + 1];
      if (next && next.role === "assistant") {
        const a = truncateExcerpt(next.content, 110);
        exchangeLines.push(`- 第 ${turnIndex} 轮：问「${imgNote}${q}」→ 答：${a}`);
        i += 1;
      } else {
        exchangeLines.push(`- 第 ${turnIndex} 轮：问「${imgNote}${q}」`);
      }
    } else {
      turnIndex += 1;
      const a = truncateExcerpt(msg.content, 110);
      exchangeLines.push(`- 第 ${turnIndex} 轮（助手补充）：${a}`);
    }
  }

  const budget = Math.max(240, maxSummaryChars);
  let currentLen = lines.join("\n").length;

  // Preserve the opening turn when it fits, then fill remaining space with the most recent older exchanges.
  let keptFirst = false;
  const selectedTail: string[] = [];
  if (exchangeLines.length > 0 && currentLen + exchangeLines[0].length + 1 <= budget) {
    keptFirst = true;
    currentLen += exchangeLines[0].length + 1;
  }

  const tailStart = keptFirst ? 1 : 0;
  for (let i = exchangeLines.length - 1; i >= tailStart; i -= 1) {
    const line = exchangeLines[i];
    if (currentLen + line.length + 1 > budget) {
      break;
    }
    selectedTail.unshift(line);
    currentLen += line.length + 1;
  }

  const omittedTurns = exchangeLines.length - (keptFirst ? 1 : 0) - selectedTail.length;
  if (keptFirst) {
    lines.push(exchangeLines[0]);
  }
  if (omittedTurns > 0) {
    lines.push(
      keptFirst
        ? `- （另有中间的 ${omittedTurns} 轮常规问答已省略）`
        : `- （另有更早的 ${omittedTurns} 轮常规问答已省略）`,
    );
  }
  lines.push(...selectedTail);

  return {
    summaryBlock: lines.join("\n"),
    droppedImageCount,
  };
}

/**
 * Find a valid split index into `messages` so that `messages.slice(splitIndex)`
 * keeps up to `desiredRecentCount` messages and starts on a `user` turn whenever possible.
 */
function findUserAlignedSplitIndex(
  messages: ChatMessage[],
  desiredRecentCount: number,
): number {
  const minSplit = 1;
  const rawStart = Math.max(minSplit, messages.length - desiredRecentCount);
  for (let i = rawStart; i < messages.length; i += 1) {
    if (messages[i].role === "user") {
      return i;
    }
  }
  // Fallback: look slightly earlier for a user turn while still leaving at least 1 older message
  for (let i = rawStart - 1; i >= minSplit; i -= 1) {
    if (messages[i].role === "user") {
      return i;
    }
  }
  return rawStart;
}

/**
 * Token-budget-driven Context Compaction for multi-turn Expert Chat.
 * When estimated prompt tokens cross `triggerRatio` (default 70%) of the model's
 * context window, older messages are folded into a structured summary that preserves
 * safety/conservation/species conclusions while keeping the most recent turns verbatim.
 */
export function compactChatHistoryForContextWindow(
  options: ContextCompactionOptions,
): ContextCompactionResult {
  const {
    messages,
    contextWindow,
    reservedTokens = 0,
    triggerRatio = CONTEXT_COMPACTION_TRIGGER_RATIO,
    targetRatio = CONTEXT_COMPACTION_TARGET_RATIO,
    keepRecentMessages = DEFAULT_PROTECTED_RECENT_MESSAGES,
    maxInputTokensOverride,
  } = options;

  const safeWindow = Math.max(1024, contextWindow);
  const triggerTokens = Math.max(
    256,
    maxInputTokensOverride ?? Math.floor(safeWindow * triggerRatio),
  );
  const effectiveTargetRatio = Math.min(targetRatio, triggerRatio * 0.8);
  const targetTokens = Math.max(
    128,
    maxInputTokensOverride
      ? Math.floor(maxInputTokensOverride * (effectiveTargetRatio / triggerRatio))
      : Math.floor(safeWindow * effectiveTargetRatio),
  );

  const historyTokensBefore = messages.reduce(
    (sum, msg) => sum + estimateChatMessageTokens(msg),
    0,
  );
  const estimatedTokensBefore = reservedTokens + historyTokensBefore;

  if (estimatedTokensBefore <= triggerTokens || messages.length <= 2) {
    return {
      compacted: false,
      messages,
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
      savedTokens: 0,
      compactedMessageCount: 0,
      keptRecentCount: messages.length,
      droppedImageCount: 0,
      triggerTokens,
      targetTokens,
      contextWindow: safeWindow,
    };
  }

  let desiredRecent = Math.min(keepRecentMessages, Math.max(1, messages.length - 1));
  let splitIndex = findUserAlignedSplitIndex(messages, desiredRecent);

  // Shrink the verbatim recent window progressively if recent turns alone exceed target budget.
  while (desiredRecent > 2) {
    const candidateRecent = messages.slice(splitIndex);
    const candidateRecentTokens = candidateRecent.reduce(
      (sum, msg) => sum + estimateChatMessageTokens(msg),
      0,
    );
    if (reservedTokens + candidateRecentTokens + 220 <= targetTokens) {
      break;
    }
    desiredRecent -= 2;
    const nextSplit = findUserAlignedSplitIndex(messages, Math.max(1, desiredRecent));
    if (nextSplit <= splitIndex) break;
    splitIndex = nextSplit;
  }

  const olderMessages = messages.slice(0, splitIndex);
  let recentMessages = messages.slice(splitIndex);
  let extraDroppedImages = 0;

  // If non-final recent turns still push over budget due to images, strip older recent images first
  // while always preserving the latest user turn's text and attached images intact.
  const latestUserIdxInRecent = recentMessages.reduce(
    (last, msg, idx) => (msg.role === "user" ? idx : last),
    -1,
  );
  const recentTokensRaw = recentMessages.reduce(
    (sum, msg) => sum + estimateChatMessageTokens(msg),
    0,
  );
  if (reservedTokens + recentTokensRaw + 220 > targetTokens) {
    recentMessages = recentMessages.map((msg, idx) => {
      if (idx === latestUserIdxInRecent || !msg.images?.length) return msg;
      extraDroppedImages += msg.images.length;
      return {
        ...msg,
        images: undefined,
        content: msg.content.trim() || "[历史附带照片]",
      };
    });
  }

  const recentTokens = recentMessages.reduce(
    (sum, msg) => sum + estimateChatMessageTokens(msg),
    0,
  );
  const remainingTokenBudgetForSummary = Math.max(
    180,
    Math.min(1800, targetTokens - reservedTokens - recentTokens),
  );
  // Roughly 1.6 chars per token for Chinese-heavy summaries
  const maxSummaryChars = Math.max(280, Math.floor(remainingTokenBudgetForSummary * 1.6));

  const { summaryBlock, droppedImageCount } = buildStructuredSummary(
    olderMessages,
    maxSummaryChars,
  );

  const summaryTokens = estimateTextTokens(summaryBlock);
  const estimatedTokensAfter = reservedTokens + summaryTokens + recentTokens;
  const savedTokens = Math.max(0, estimatedTokensBefore - estimatedTokensAfter);

  return {
    compacted: true,
    messages: recentMessages,
    summaryBlock,
    estimatedTokensBefore,
    estimatedTokensAfter,
    savedTokens,
    compactedMessageCount: olderMessages.length,
    keptRecentCount: recentMessages.length,
    droppedImageCount: droppedImageCount + extraDroppedImages,
    triggerTokens,
    targetTokens,
    contextWindow: safeWindow,
  };
}
