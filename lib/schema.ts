import { z } from "zod";

export const ALLOWED_IMAGE_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIMES)[number];

export const MAX_IMAGES = 3;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2MB

export const ORGANISM_CATEGORIES = [
  "plant",
  "animal",
  "fungi",
  "insect",
  "other",
] as const;

export type OrganismCategory = (typeof ORGANISM_CATEGORIES)[number];


export const IDENTIFY_STATUSES = [
  "identified",
  "needs_more_info",
  "not_organism",
] as const;

export type IdentifyStatus = (typeof IDENTIFY_STATUSES)[number];

export const MOCK_SCENARIOS = [
  "identified",
  "needs_more_info",
  "danger",
] as const;

export type MockScenario = (typeof MOCK_SCENARIOS)[number];

/**
 * Strip optional `data:image/...;base64,` prefix and whitespace from a Base64 string.
 */
export function normalizeBase64Image(raw: string): string {
  const trimmed = raw.trim();
  const commaIndex = trimmed.indexOf(",");
  if (trimmed.startsWith("data:") && commaIndex !== -1) {
    return trimmed.slice(commaIndex + 1).replace(/\s+/g, "");
  }
  return trimmed.replace(/\s+/g, "");
}

/**
 * Estimate decoded byte length of a Base64 string without allocating a full buffer first.
 */
export function estimateBase64Bytes(base64: string): number {
  const cleaned = normalizeBase64Image(base64);
  if (!cleaned) return 0;
  let padding = 0;
  if (cleaned.endsWith("==")) padding = 2;
  else if (cleaned.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export const ImageMetadataSchema = z.object({
  capturedAt: z.string().max(100).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

export type ImageMetadata = z.infer<typeof ImageMetadataSchema>;

export const IdentifyImageInputSchema = z.object({
  mimeType: z.enum(ALLOWED_IMAGE_MIMES, {
    message: "仅支持 image/jpeg、image/png、image/webp 格式的图片。",
  }),
  data: z
    .string()
    .min(1, "图片数据不能为空。")
    .transform((val) => normalizeBase64Image(val))
    .refine((val) => val.length > 0 && BASE64_PATTERN.test(val), {
      message: "图片 Base64 编码格式无效。",
    })
    .refine((val) => estimateBase64Bytes(val) <= MAX_IMAGE_BYTES, {
      message: "单张图片大小不能超过 2MB，请压缩后重试。",
    }),
  metadata: ImageMetadataSchema.optional(),
});

export type IdentifyImageInput = z.infer<typeof IdentifyImageInputSchema>;

export const IdentifyContextSchema = z.object({
  capturedAt: z.string().max(100).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  locationName: z.string().max(200).optional(),
});

export type IdentifyContext = z.infer<typeof IdentifyContextSchema>;

export const PreviousAnalysisSchema = z.object({
  common_name: z.string().max(120).optional(),
  scientific_name: z.string().max(160).optional(),
  category: z.string().max(40).optional(),
  confidence: z.number().min(0).max(1).optional(),
  summary: z.string().max(1200).optional(),
  clarification_questions: z.array(z.string().max(300)).max(5).optional(),
});

export type PreviousAnalysis = z.infer<typeof PreviousAnalysisSchema>;

export const ModelIdInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]{1,63}$/i, "模型标识格式无效。");

export const ThinkingLevelInputSchema = z.enum([
  "MINIMAL",
  "LOW",
  "MEDIUM",
  "HIGH",
  "XHIGH",
]);

export const IdentifyRequestSchema = z.object({
  images: z
    .array(IdentifyImageInputSchema)
    .min(1, "请至少上传 1 张图片。")
    .max(MAX_IMAGES, "单次最多上传 3 张图片。"),
  userNote: z.string().max(1000, "补充描述不能超过 1000 字。").optional(),
  context: IdentifyContextSchema.optional(),
  previousAnalysis: PreviousAnalysisSchema.optional(),
  mockScenario: z.enum(MOCK_SCENARIOS).optional(),
  model: ModelIdInputSchema.optional(),
  thinkingLevel: ThinkingLevelInputSchema.optional(),
});

export type IdentifyRequest = z.infer<typeof IdentifyRequestSchema>;

export const TAXONOMY_RANKS = ["kingdom", "phylum", "class", "order", "family", "genus", "species"] as const;
export type TaxonomyRank = (typeof TAXONOMY_RANKS)[number];
export const TAXONOMY_LABELS: Record<TaxonomyRank, string> = {
  kingdom: "界", phylum: "门", class: "纲", order: "目", family: "科", genus: "属", species: "种",
};

export const TaxonomySchema = z.object({
  kingdom: z.string().optional(),
  phylum: z.string().optional(),
  class: z.string().optional(),
  order: z.string().optional(),
  family: z.string().catch("未知科"),
  genus: z.string().catch("未知属"),
  species: z.string().optional(),
  hybrid: z.string().optional(),
  source: z.enum(["inaturalist", "model", "mock"]).optional(),
});

export type Taxonomy = z.infer<typeof TaxonomySchema>;


export const ReferenceImageSchema = z.object({
  url: z.string(),
  preview_data_url: z.string().max(66_000).regex(/^data:image\/webp;base64,[a-zA-Z0-9+/]+=*$/).optional().catch(undefined),
  original_url: z.string().optional(),
  title: z.string(),
  source: z.enum(["wikipedia", "wikimedia_commons", "inaturalist"]),
  page_url: z.string().optional(),
  file_name: z.string().optional(),
  author: z.string().optional(),
  license: z.string().optional(),
  license_url: z.string().optional(),
});

export type ReferenceImage = z.infer<typeof ReferenceImageSchema>;

export const PlantConservationSchema = z.object({
  scientific_name: z.string(),
  checked_at: z.string(),
  snapshot_date: z.string().optional(),
  protection: z.object({
    level: z.enum(["国家一级", "国家二级"]),
    source_url: z.string().url(),
    source_title: z.string(),
  }).optional(),
  iucn: z.object({
    category: z.enum(["EX", "EW", "CR", "EN", "VU", "NT"]),
    level: z.enum(["灭绝", "野外灭绝", "极危", "濒危", "易危", "近危"]),
    source_url: z.string().url(),
    source_title: z.string(),
  }).optional(),
  selected_tag: z.object({
    label: z.enum(["保护级别", "濒危等级"]),
    value: z.enum(["国家一级", "国家二级", "灭绝", "野外灭绝", "极危", "濒危", "易危", "近危"]),
  }).optional(),
  lookup_notes: z.array(z.string()).optional(),
});

export type PlantConservation = z.infer<typeof PlantConservationSchema>;

export const AnimalConservationSchema = PlantConservationSchema.extend({
  protection: z.object({
    level: z.enum(["国家一级", "国家二级", "三有动物"]),
    source_url: z.string().url(),
    source_title: z.string(),
    listed_name: z.string().optional(),
    scope_note: z.string().optional(),
  }).optional(),
  selected_tag: z.object({
    label: z.enum(["保护级别", "濒危等级"]),
    value: z.enum(["国家一级", "国家二级", "三有动物", "灭绝", "野外灭绝", "极危", "濒危", "易危", "近危"]),
  }).optional(),
});
export type AnimalConservation = z.infer<typeof AnimalConservationSchema>;

export const VerificationSchema = z.object({
  source: z.enum(["inaturalist", "unverified"]).catch("unverified"),
  taxon_id: z.number().optional(),
  reference_image_url: z.string().optional(),
  reference_source: z.enum(["inaturalist", "wikipedia", "wikimedia_commons"]).optional(),
  reference_title: z.string().optional(),
  reference_images: z.array(ReferenceImageSchema).max(3).optional(),
  reference_issue: z.enum(["search_failed", "not_found", "load_failed", "review_failed", "no_match", "timeout"]).optional().catch(undefined),
  wikipedia_url: z.string().optional(),
  conservation_status: z.string().optional(),
  plant_conservation: PlantConservationSchema.optional(),
  animal_conservation: AnimalConservationSchema.optional(),
  insect_conservation: AnimalConservationSchema.optional(),
  fungi_conservation: PlantConservationSchema.optional(),
  local_observations_count: z.number().optional(),
});

export type Verification = z.infer<typeof VerificationSchema>;

export const PlantTagSchema = z.object({
  label: z.string().trim().min(1).max(12),
  value: z.string().trim().min(1),
  // Optional complete wording from older compact-tag records.
  detail: z.string().optional(),
});

export const PlantSectionSchema = z.object({
  title: z.string().trim().min(1).max(30),
  paragraph: z.string(),
  points: z.array(z.string()).min(1),
});

export const PlantProfileSchema = z.object({
  fragrance_featured: z.boolean(),
  tags: z.array(PlantTagSchema).length(4),
  appearance: z.string().trim().min(1),
  sections: z.array(PlantSectionSchema).length(3),
  notice_type: z.enum(["none", "safety", "usage"]).optional(),
  fun_fact: z.string().trim().min(1),
});

export type PlantTag = z.infer<typeof PlantTagSchema>;
export const AnimalTagsSchema = z.array(PlantTagSchema).length(4);
export const AnimalProfileSchema = z.object({
  sections: z.array(PlantSectionSchema).length(3),
  fun_fact: z.string().trim().min(1),
});
export type AnimalProfile = z.infer<typeof AnimalProfileSchema>;
export const InsectProfileSchema = AnimalProfileSchema.extend({
  health_risk_section: z.union([z.literal(2), z.literal(3)]).optional(),
});
export type InsectProfile = z.infer<typeof InsectProfileSchema>;
export const FungiProfileSchema = AnimalProfileSchema;
export type FungiProfile = z.infer<typeof FungiProfileSchema>;
export const GeographyTagsSchema = z.object({
  origin: z.object({ valuable: z.boolean(), value: z.string() }),
  distribution: z.object({ valuable: z.boolean(), value: z.string() }),
  selected: z.enum(["原产地", "分布"]).optional(),
});
export type GeographyTags = z.infer<typeof GeographyTagsSchema>;
export type PlantSection = z.infer<typeof PlantSectionSchema>;
export type PlantProfile = z.infer<typeof PlantProfileSchema>;

export const IdentificationSchema = z.object({
  category: z.enum(ORGANISM_CATEGORIES).catch("other"),
  common_name: z.string().min(1).catch("未定种生物"),
  scientific_name: z.string().catch(""),
  taxonomy: TaxonomySchema.catch({ family: "未知科", genus: "未知属" }),
  confidence: z
    .number()
    .transform((n) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5))
    .catch(0.5),
  key_visual_features: z.array(z.string()).catch([]),
  risk_notes: z.string().catch(""),
  habitat_and_care: z.string().catch("暂无生境与养护说明。"),
  origin_widespread: z.boolean().optional(),
  geography_tags: GeographyTagsSchema.optional(),
  plant_profile: PlantProfileSchema.optional(),
  animal_tags: AnimalTagsSchema.optional(),
  animal_appearance: z.string().trim().min(1).optional(),
  animal_profile: AnimalProfileSchema.optional(),
  insect_tags: AnimalTagsSchema.optional(),
  insect_appearance: z.string().trim().min(1).optional(),
  insect_profile: InsectProfileSchema.optional(),
  fungi_tags: AnimalTagsSchema.optional(),
  fungi_appearance: z.string().trim().min(1).optional(),
  fungi_profile: FungiProfileSchema.optional(),
  verification: VerificationSchema.catch({ source: "unverified" }),
});

export const TokenUsageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  candidates_tokens: z.number().int().nonnegative(),
  thoughts_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
  context_window: z.number().int().positive(),
  estimated: z.boolean().optional(),
});

export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const ActiveSkillSchema = z.object({
  id: z.string(),
  title: z.string(),
});

export type ActiveSkill = z.infer<typeof ActiveSkillSchema>;

export const PipelineTraceStepSchema = z.object({
  step: z.string(),
  status: z.enum(["ok", "skipped", "degraded"]),
  duration_ms: z.number(),
  detail: z.string(),
  usage: TokenUsageSchema.optional(),
});

export type PipelineTraceStep = z.infer<typeof PipelineTraceStepSchema>;

export const TRACE_SPAN_KINDS = [
  "agent",
  "llm",
  "tool",
  "verifier",
  "repair",
  "guardrail",
] as const;

export type TraceSpanKind = (typeof TRACE_SPAN_KINDS)[number];

export const TraceSpanSchema = z.object({
  trace_id: z.string(),
  span_id: z.string(),
  parent_span_id: z.string().optional(),
  name: z.string(),
  kind: z.enum(TRACE_SPAN_KINDS),
  status: z.enum(["ok", "skipped", "degraded", "error"]),
  started_at: z.string(),
  start_offset_ms: z.number().nonnegative(),
  duration_ms: z.number().nonnegative(),
  round: z.number().int().nonnegative().optional(),
  detail: z.string(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  usage: TokenUsageSchema.optional(),
  cache_hit: z.boolean().optional(),
  error_code: z.string().optional(),
  attributes: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional(),
});

export type TraceSpan = z.infer<typeof TraceSpanSchema>;

export const AgentIdentifyResponseSchema = z.object({
  status: z.enum(IDENTIFY_STATUSES),
  reply_markdown: z.string(),
  thinking_summary: z.string().optional(),
  clarification_questions: z.array(z.string()).catch([]),
  identification: IdentificationSchema.optional(),
  pipeline_trace: z.array(PipelineTraceStepSchema),
  trace_id: z.string().optional(),
  trace_spans: z.array(TraceSpanSchema).optional(),
  active_skills: z.array(ActiveSkillSchema).optional(),
  usage: TokenUsageSchema.optional(),
  cumulative_usage: TokenUsageSchema.optional(),
  model: z.string().optional(),
  thinking_level: ThinkingLevelInputSchema.optional(),
  degraded: z.boolean().optional(),
});

export type AgentIdentifyResponse = {
  status: "identified" | "needs_more_info" | "not_organism";
  reply_markdown: string;
  thinking_summary?: string;
  clarification_questions: string[];
  identification?: {
    category: "plant" | "animal" | "fungi" | "insect" | "other";
    common_name: string;
    scientific_name: string;
    taxonomy: Taxonomy;
    confidence: number;
    key_visual_features: string[];
    risk_notes?: string;
    habitat_and_care: string;
    origin_widespread?: boolean;
    geography_tags?: GeographyTags;
    plant_profile?: PlantProfile;
    animal_tags?: PlantTag[];
    animal_appearance?: string;
    animal_profile?: AnimalProfile;
    insect_tags?: PlantTag[];
    insect_appearance?: string;
    insect_profile?: InsectProfile;
    fungi_tags?: PlantTag[];
    fungi_appearance?: string;
    fungi_profile?: FungiProfile;
    verification: Verification;
  };
  pipeline_trace: PipelineTraceStep[];
  trace_id?: string;
  trace_spans?: TraceSpan[];
  active_skills?: ActiveSkill[];
  usage?: TokenUsage;
  cumulative_usage?: TokenUsage;
  model?: string;
  thinking_level?: z.infer<typeof ThinkingLevelInputSchema>;
  degraded?: boolean;
};

export const MAX_CHAT_HISTORY = 100;

export const ChatMessageSchema = z
  .object({
    id: z.string().max(100).optional(),
    role: z.enum(["user", "assistant"]),
    content: z.string().max(16000, "单条消息过长。"),
    images: z
      .array(IdentifyImageInputSchema)
      .max(MAX_IMAGES, "单条消息最多附带 3 张图片。")
      .optional(),
    thinking_summary: z.string().optional(),
    active_skills: z.array(ActiveSkillSchema).optional(),
    pipeline_trace: z.array(PipelineTraceStepSchema).optional(),
    trace_id: z.string().optional(),
    trace_spans: z.array(TraceSpanSchema).optional(),
    usage: TokenUsageSchema.optional(),
    cumulative_usage: TokenUsageSchema.optional(),
    model: z.string().optional(),
    thinking_level: ThinkingLevelInputSchema.optional(),
    timestamp: z.string().optional(),
  })
  .refine(
    (msg) =>
      msg.content.trim().length > 0 ||
      Boolean(msg.images && msg.images.length > 0),
    {
      message: "消息内容不能为空，请至少输入文字或上传 1 张照片。",
    },
  );

export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const ChatIdentificationContextSchema = z.object({
  status: z.enum(IDENTIFY_STATUSES),
  reply_markdown: z.string().max(16000),
  identification: IdentificationSchema.optional(),
  context: IdentifyContextSchema.optional(),
  images: z
    .array(IdentifyImageInputSchema)
    .max(MAX_IMAGES, "原始样本图片最多 3 张。")
    .optional(),
});

export type ChatIdentificationContext = z.infer<
  typeof ChatIdentificationContextSchema
>;

export const ChatRequestSchema = z
  .object({
    messages: z
      .array(ChatMessageSchema)
      .min(1, "对话消息不能为空。")
      .max(
        MAX_CHAT_HISTORY,
        `单次对话历史最多保留 ${MAX_CHAT_HISTORY} 条消息。`,
      ),
    identificationContext: ChatIdentificationContextSchema.optional(),
    mockScenario: z.enum(MOCK_SCENARIOS).optional(),
    model: ModelIdInputSchema.optional(),
    thinkingLevel: ThinkingLevelInputSchema.optional(),
  })
  .refine(
    (req) => {
      const specimenImgs = req.identificationContext?.images?.length ?? 0;
      const chatImgs = req.messages.reduce(
        (sum, m) => sum + (m.images?.length ?? 0),
        0,
      );
      return specimenImgs + chatImgs <= 9;
    },
    {
      message: "单次对话请求附带的图片总数不能超过 9 张。",
    },
  );

export type ChatRequest = z.infer<typeof ChatRequestSchema>;

export type AgentChatResponse = {
  reply_markdown: string;
  thinking_summary?: string;
  pipeline_trace: PipelineTraceStep[];
  trace_id?: string;
  trace_spans?: TraceSpan[];
  active_skills?: ActiveSkill[];
  usage?: TokenUsage;
  cumulative_usage?: TokenUsage;
  model?: string;
  thinking_level?: z.infer<typeof ThinkingLevelInputSchema>;
};

export type FieldGuideEntry = {
  id: string;
  createdAt: string;
  updatedAt: string;
  thumbnails: string[];
  photoMetadata?: Array<ImageMetadata | undefined>;
  userNote?: string;
  context?: IdentifyContext;
  result: AgentIdentifyResponse;
  chatHistory: ChatMessage[];
  favorite: boolean;
};
