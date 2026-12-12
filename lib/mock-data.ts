import { estimateTextTokens, GEMMA_4_CONTEXT_WINDOW } from "./context-window";
import type { AgentEventListener } from "./harness/events";
import { TOOL_PROFILES } from "./harness/policy";
import { createSpanId, createTraceId } from "./harness/trace";
import { resolveModelSpec } from "./model-spec";
import type {
  AgentChatResponse,
  AgentIdentifyResponse,
  ChatRequest,
  IdentifyRequest,
  MockScenario,
  PipelineTraceStep,
  TraceSpan,
} from "./schema";
import { listSkillMetadata, readSkill } from "./skills";
import { DEMO_MONSTERA_PHOTOS } from "./demo-reference-photos";
import { normalizePlantProfile, plantProfileToMarkdown } from "./plant-profile";
import {
  fungiReportToMarkdown,
  normalizeFungiAppearance,
  normalizeFungiProfile,
  normalizeFungiTags,
} from "./fungi-profile";

/** Demo fixture only; production Skill choices always come from native model calls. */
function mockSkillPlan(category?: string) {
  const metadata = listSkillMetadata().find((candidate) => candidate.id === category);
  const skill = metadata ? readSkill(metadata.id) : undefined;
  const skills = skill ? [{ id: skill.id, title: skill.title }] : [];
  const trace: PipelineTraceStep[] = [
    {
      step: "skill_catalog", status: "ok", duration_ms: 0,
      detail: "MOCK_MODE：模拟向模型披露 Skill 名称与适用场景，未调用真实 API。",
    },
    {
      step: "skill_load", status: skill ? "ok" : "skipped", duration_ms: 0,
      detail: skill
        ? `MOCK_MODE：模拟模型调用 read_skill 读取 ${skill.title}(${skill.id})，未调用真实 API。`
        : "MOCK_MODE：模拟模型不读取领域 Skill，使用基础规范。",
    },
  ];
  return { skills, trace, estimatedTokens: skill ? estimateTextTokens(skill.body) : 0 };
}

function createBotanicalMockSvgDataUrl(title: string, subtitle: string, bg: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="420" viewBox="0 0 640 420">
    <rect width="640" height="420" fill="${bg}"/>
    <circle cx="320" cy="185" r="105" fill="${accent}" fill-opacity="0.16"/>
    <path d="M320 270 C320 205 265 155 245 120 C295 125 320 165 320 205 C320 165 345 125 395 120 C375 155 320 205 320 270 Z" fill="${accent}" fill-opacity="0.72"/>
    <text x="320" y="325" font-family="sans-serif" font-size="24" font-weight="600" text-anchor="middle" fill="#18221B">${title}</text>
    <text x="320" y="356" font-family="serif" font-style="italic" font-size="17" text-anchor="middle" fill="#546458">${subtitle}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const MOCK_IDENTIFIED: AgentIdentifyResponse = {
  status: "identified",
  reply_markdown: [
    "### 识别结论：龟背竹（*Monstera deliciosa*）",
    "",
    "综合叶片的羽状深裂、叶脉间椭圆形穿孔（窗孔）以及厚革质光泽叶面，判定为天南星科龟背竹属的 **龟背竹**（*Monstera deliciosa*）。",
    "",
    "- **形态依据**：成熟叶片呈心形至阔卵形，叶缘羽状深裂且靠近中脉处伴有天然窗孔；叶柄粗壮，节间常见气生根。",
    "- **居家安全提示**：全株汁液含不溶性草酸钙针晶，接触皮肤可能致敏，**对猫狗宠物与儿童有明显刺激性及误食风险**。",
  ].join("\n"),
  thinking_summary: [
    "1. 先观察叶片整体轮廓：心形基部、革质深绿叶面，叶缘存在规则的羽状裂口与闭合窗孔，这是龟背竹属（Monstera）成熟叶的典型特征。",
    "2. 排除易混近缘种：姬龟背（Rhaphidophora tetrasperma）叶片明显更小（通常 10~15cm）且极少出现封闭式窗孔；春羽（Thaumatophyllum bipinnatifidum）裂片呈波浪状且无中脉附近椭圆形穿孔。",
    "3. 结合气生根与粗壮叶柄特征，置信度评估为 0.94。安全性方面，天南星科植物普遍含草酸钙针晶，必须提示对猫狗有毒与汁液致敏风险。",
  ].join("\n"),
  clarification_questions: [],
  identification: {
    category: "plant",
    common_name: "龟背竹",
    scientific_name: "Monstera deliciosa",
    taxonomy: {
      kingdom: "植物界 (Plantae)",
      phylum: "维管植物门 (Tracheophyta)",
      class: "百合纲 (Liliopsida)",
      order: "泽泻目 (Alismatales)",
      family: "天南星科 (Araceae)",
      genus: "龟背竹属 (Monstera)",
      species: "龟背竹 (Monstera deliciosa)",
      source: "mock",
    },
    confidence: 0.94,
    key_visual_features: [
      "心形阔卵状厚革质叶片",
      "羽状深裂伴闭合椭圆形窗孔",
      "叶脉呈羽状并行凹陷",
      "茎节处具粗壮气生根",
    ],
    risk_notes: "全株汁液含不溶性草酸钙针晶，误食会引发口腔刺痛、流涎及消化道不适，对猫、犬等家庭宠物有毒；修剪时建议佩戴手套。",
    habitat_and_care:
      "原产中美洲热带雨林下层，喜温暖湿润与明亮散射光（忌夏季烈日直晒）。室内养护采用疏松透气的泥炭+树皮+珍珠岩混合基质，见干见湿，冬季保持 10℃ 以上即可。",
    plant_profile: {
      fragrance_featured: false,
      tags: [
        { label: "原产地", value: "中美洲" },
        { label: "观赏部位", value: "叶片" },
        { label: "叶形", value: "深裂具窗孔" },
        { label: "株型", value: "攀援藤本" },
      ],
      appearance: "阔叶舒展，天然窗孔错落其间——浓绿相衬，自有疏朗从容的姿态。",
      sections: [
        { title: "辨识要点", paragraph: "本次演示以成熟叶片的轮廓、裂口与窗孔作为主要辨识线索。", points: [
          "叶片呈心形至阔卵形，叶缘羽状深裂，叶面有闭合的椭圆形窗孔。",
          "叶面厚实而有光泽，粗壮叶柄与舒展的叶片共同形成鲜明轮廓。",
          "该物种的茎节通常可见气生根，进一步核对时可补拍相应部位。",
        ] },
        { title: "栽培与观赏", paragraph: "龟背竹以叶形见长，适合在明亮散射光中观赏其生长变化。", points: [
          "光照：避开夏季烈日直晒，保持明亮的散射光与良好通风。",
          "水分：使用疏松透气、排水良好的基质，结合盆土干湿调整浇水。",
          "支撑：随植株生长提供合适支架，给叶片留出舒展空间。",
        ] },
        { title: "安全提醒", paragraph: "植株汁液具有刺激性，家庭摆放与修剪时需留意儿童及宠物。", points: [
          "避免啃咬叶片或接触汁液，对猫狗有毒；修剪时建议戴手套。",
          "宠物疑似误食或出现流涎、呕吐等异常时，保留照片并联系宠物医院，避免自行催吐。",
          "图像识别不能作为食用或入药依据。",
        ] },
      ],
      notice_type: "safety",
      fun_fact: "龟背竹的名字里虽然有一个“竹”字，它在分类上却属于天南星科。成熟叶片上的裂口与窗孔，正是观察它时值得留意的细节。",
    },
    verification: {
      source: "inaturalist",
      taxon_id: 122521,
      reference_image_url: createBotanicalMockSvgDataUrl(
        "龟背竹 · iNaturalist 参考图",
        "Monstera deliciosa (Mock)",
        "#EDF5EE",
        "#1F5E3B",
      ),
      wikipedia_url: "https://zh.wikipedia.org/wiki/%E9%BE%9F%E8%83%8C%E7%AB%B9",
      conservation_status: "LC 无危 (IUCN)",
      local_observations_count: 38,
    },
  },
  pipeline_trace: [
    {
      step: "gemma_identify",
      status: "ok",
      duration_ms: 820,
      detail: "MOCK_MODE 已开启：返回内置识别成功含思考过程样本。",
    },
    {
      step: "json_parse",
      status: "ok",
      duration_ms: 2,
      detail: "结构化校验通过。",
    },
    {
      step: "inaturalist_verify",
      status: "ok",
      duration_ms: 14,
      detail: "模拟核验 Taxon #122521 (Monstera deliciosa)。",
    },
  ],
  usage: {
    prompt_tokens: 1840,
    candidates_tokens: 580,
    thoughts_tokens: 1200,
    total_tokens: 3620,
    context_window: GEMMA_4_CONTEXT_WINDOW,
    estimated: false,
  },
};

const MOCK_NEEDS_MORE_INFO: AgentIdentifyResponse = {
  status: "needs_more_info",
  reply_markdown: [
    "### 初步判断：疑似伞菌目野生真菌（关键特征暂不完整）",
    "",
    "当前照片仅能看到菌盖顶部轮廓，**未能清晰展示菌盖下方的菌褶/菌孔排列与菌柄基部形态**，且环境光线偏暗，因此目前置信度较低（48%），无法准确锁定到具体物种。",
    "",
    "> ⚠️ **安全提醒**：野生蘑菇与真菌形态极其多变，照片识别无法作为可食用依据，严禁仅凭图片采摘或食用野生菌类。",
  ].join("\n"),
  thinking_summary: [
    "1. 画面中可见半球形淡褐色菌盖，但缺乏菌褶颜色、菌环及菌托等核心分类学依据。",
    "2. 伞菌目下属多个科（如鹅膏科、丝膜菌科、口蘑科）在仅看菌盖背面时高度相似，且其中包含剧毒种类。",
    "3. 置信度低于 0.75 阈值（当前评估 0.48），必须触发主动追问流程，请用户补拍菌盖腹面菌褶特写、菌柄基部及生境底物。",
  ].join("\n"),
  clarification_questions: [
    "请把手机放低或使用小镜子，补拍一张清晰的「菌盖下方菌褶/菌孔」特写（无需拔起整株）。",
    "请补拍「菌柄全貌及靠近地面基部」的照片，观察是否有菌环或膨大菌托。",
    "请补充说明它生长在腐木、落叶层还是草地土壤上，以及菌盖直径大约几厘米？",
  ],
  identification: {
    category: "fungi",
    common_name: "疑似伞菌目野生真菌（待补拍确认）",
    scientific_name: "",
    taxonomy: {
      family: "伞菌目待定科 (Agaricales)",
      genus: "属待定",
    },
    confidence: 0.48,
    key_visual_features: [
      "菌盖呈半球形至微凸",
      "表面呈浅褐至米白色",
      "菌褶与菌柄基部被视角遮挡",
    ],
    risk_notes: "在未能确认菌褶、孢子印与菌托特征前，无法排除有毒近缘种。注意：野生蘑菇与真菌形态极其多变，照片识别无法作为可食用依据，严禁仅凭网络图片采摘或食用野生菌类。",
    habitat_and_care:
      "野生真菌多腐生或与特定乔木形成菌根共生。建议仅做原地拍照记录，切勿随意采摘或品尝。",
    verification: {
      source: "unverified",
    },
  },
  pipeline_trace: [
    {
      step: "gemma_identify",
      status: "ok",
      duration_ms: 760,
      detail: "MOCK_MODE 已开启：返回低置信度需要补拍追问样本。",
    },
    {
      step: "json_parse",
      status: "ok",
      duration_ms: 2,
      detail: "结构化校验通过。",
    },
    {
      step: "inaturalist_verify",
      status: "skipped",
      duration_ms: 0,
      detail: "当前状态为 needs_more_info，待补充信息后再行权威核验。",
    },
  ],
  usage: {
    prompt_tokens: 1720,
    candidates_tokens: 460,
    thoughts_tokens: 1090,
    total_tokens: 3270,
    context_window: GEMMA_4_CONTEXT_WINDOW,
    estimated: false,
  },
};

const MOCK_DANGER: AgentIdentifyResponse = {
  status: "identified",
  reply_markdown: [
    "### 🚨 高危警告：毒蝇鹅膏菌（*Amanita muscaria*）",
    "",
    "根据鲜艳的红色菌盖、表面散落的白色疣状鳞片（菌幕残余）、白色菌环及菌柄基部膨大特征，高度匹配鹅膏科的 **毒蝇鹅膏菌**（*Amanita muscaria*）。",
    "",
    "- **毒性风险**：含有蝇蕈醇（Muscimol）与鹅膏蕈氨酸（Ibotenic acid）等**神经致幻毒素**，误食可引起剧烈恶心呕吐、谵妄、抽搐甚至危及生命。",
    "- **安全红线**：野生真菌严禁采食，接触后请及时洗手，避免儿童与宠物误触误食。",
  ].join("\n"),
  thinking_summary: [
    "1. 形态特征高度显著：亮红色半球形至平展菌盖，表面分布不规则白色颗粒状鳞片。",
    "2. 菌柄白色、具明显下垂膜质菌环，基部膨大呈球状并伴多圈环状疣突。",
    "3. 需与可食用的橙盖鹅膏（Amanita caesarea）区分：橙盖鹅膏菌盖无白色颗粒状鳞片、菌褶与菌柄呈金黄色，而毒蝇鹅膏菌褶与菌柄为纯白色且表面常带白点。安全级别必须标为 danger。",
  ].join("\n"),
  clarification_questions: [],
  identification: {
    category: "fungi",
    common_name: "毒蝇鹅膏菌",
    scientific_name: "Amanita muscaria",
    taxonomy: {
      kingdom: "真菌界 (Fungi)",
      phylum: "担子菌门 (Basidiomycota)",
      class: "伞菌纲 (Agaricomycetes)",
      order: "伞菌目 (Agaricales)",
      family: "鹅膏科 (Amanitaceae)",
      genus: "鹅膏属 (Amanita)",
      species: "毒蝇鹅膏 (Amanita muscaria)",
    },
    confidence: 0.93,
    key_visual_features: [
      "鲜红至橙红色菌盖具白色疣状鳞片",
      "纯白色离生菌褶与白色菌柄",
      "菌柄上部具白色膜质菌环",
      "菌柄基部呈球状膨大并具环带",
    ],
    risk_notes: "高危有毒真菌！含鹅膏蕈氨酸及蝇蕈醇，误食可致严重神经中毒与消化道症状，严禁任何形式采摘、烹饪或食用。照片识别无法作为可食用依据，请远离并看护好儿童与宠物。",
    habitat_and_care:
      "典型外生菌根菌，常见于夏秋季针叶林（松、云杉）或桦木林下腐殖质地面。具有重要的森林生态共生价值，请原地远观拍照即可，勿采摘破坏。",
    geography_tags: {
      origin: { valuable: false, value: "" },
      distribution: { valuable: true, value: "北半球温带与寒温带林区" },
      selected: "分布",
    },
    fungi_tags: [
      { label: "生态类型", value: "典型外生菌根真菌" },
      { label: "共生林木", value: "松杉与桦木林下" },
      { label: "出菇季节", value: "夏秋雨后多见" },
      { label: "特征结构", value: "红盖白鳞配菌环" },
    ],
    fungi_appearance: "朱红伞盖散落乳白疣状鳞片——洁白菌柄挺立于林下苔藓与落叶之间",
    fungi_profile: {
      sections: [
        {
          title: "辨识要点",
          paragraph: "可结合菌盖斑点、菌褶色泽与菌柄结构综合核对：",
          points: [
            "图中可见鲜红至橙红色半球形至平展菌盖，表面分布不规则白色疣状菌幕残余。",
            "该物种通常具纯白色离生菌褶、白色菌柄及上部膜质下垂菌环。",
            "菌柄基部通常呈球状膨大并具多圈环状疣突（需完整基部视角方可核验）。",
          ],
        },
        {
          title: "森林共生与近似区分",
          paragraph: "",
          points: [
            "夏秋季常见于松、云杉或桦木等林下腐殖质地面，与乔木根系形成外生菌根共生。",
            "雨水冲刷后菌盖白色鳞片可能脱落而显露纯橙红色，易与橙盖鹅膏等近缘种混淆；橙盖鹅膏菌褶与菌柄多呈金黄色，而本种为纯白色。",
          ],
        },
        {
          title: "安全与辨毒提醒",
          paragraph: "",
          points: [
            "含有鹅膏蕈氨酸与蝇蕈醇等神经致幻毒素，误食可引起剧烈恶心呕吐、谵妄、抽搐甚至危及生命。",
            "图像识别不能作为可食用或入药依据，切勿采摘、烹饪或尝试民间辨毒偏方；接触后请及时洗手，并防止儿童及猫狗宠物靠近啃咬。",
          ],
        },
      ],
      fun_fact: "“毒蝇鹅膏”之名源自欧洲传统用法——古人曾将其碎片浸入牛奶置于窗台以麻醉并诱捕苍蝇，它也因鲜明红白配色成为童话与游戏里最经典的蘑菇原型。",
    },
    verification: {
      source: "inaturalist",
      taxon_id: 48715,
      reference_image_url: createBotanicalMockSvgDataUrl(
        "毒蝇鹅膏菌 · iNaturalist 参考图",
        "Amanita muscaria (Mock)",
        "#FDF2F2",
        "#B91C1C",
      ),
      wikipedia_url: "https://zh.wikipedia.org/wiki/%E6%AF%92%E8%A0%85%E5%82%98",
      conservation_status: "LC 无危 (IUCN)",
      local_observations_count: 12,
    },
  },
  pipeline_trace: [
    {
      step: "gemma_identify",
      status: "ok",
      duration_ms: 890,
      detail: "MOCK_MODE 已开启：返回高危有毒真菌预警样本。",
    },
    {
      step: "json_parse",
      status: "ok",
      duration_ms: 2,
      detail: "结构化校验通过。",
    },
    {
      step: "inaturalist_verify",
      status: "ok",
      duration_ms: 15,
      detail: "模拟核验 Taxon #48715 (Amanita muscaria)。",
    },
  ],
  usage: {
    prompt_tokens: 1910,
    candidates_tokens: 610,
    thoughts_tokens: 1380,
    total_tokens: 3900,
    context_window: GEMMA_4_CONTEXT_WINDOW,
    estimated: false,
  },
};

function inferScenario(input: IdentifyRequest): MockScenario {
  if (input.mockScenario) {
    return input.mockScenario;
  }
  const note = (input.userNote ?? "").toLowerCase();
  if (/毒|鹅膏|红伞|danger|toxic/.test(note)) {
    return "danger";
  }
  if (/模糊|不确定|追问|补拍|菌盖|unclear/.test(note) && !input.previousAnalysis) {
    return "needs_more_info";
  }
  return "identified";
}

export function resolveMockIdentifyResponse(
  input: IdentifyRequest,
): AgentIdentifyResponse {
  const scenario = inferScenario(input);
  const template =
    scenario === "danger"
      ? MOCK_DANGER
      : scenario === "needs_more_info"
        ? MOCK_NEEDS_MORE_INFO
        : MOCK_IDENTIFIED;

  const cloned = structuredClone(template);
  if (cloned.identification) cloned.identification.taxonomy.source = "mock";
  if (cloned.status === "identified" && cloned.identification) {
    const id = cloned.identification;
    if (id.category === "plant") {
      id.plant_profile = normalizePlantProfile(id.plant_profile, id);
      cloned.reply_markdown = plantProfileToMarkdown(id.plant_profile);
      delete id.plant_profile.notice_type;
    }
    if (id.category === "fungi" && id.fungi_profile) {
      id.fungi_tags = normalizeFungiTags(id.fungi_tags, id);
      id.fungi_appearance = normalizeFungiAppearance(id.fungi_appearance, id);
      id.fungi_profile = normalizeFungiProfile(id.fungi_profile, id);
      cloned.reply_markdown = fungiReportToMarkdown(
        cloned.reply_markdown,
        id.fungi_tags,
        id.fungi_appearance,
        id.fungi_profile,
      );
    }
    const simulatedImages = [
      { bg: "#E4EBDD", accent: "#396844" },
      { bg: "#F0E5D8", accent: "#7A8E45" },
      { bg: "#DEE8E2", accent: "#45765E" },
    ].map((palette, index) => ({
      url: createBotanicalMockSvgDataUrl(id.common_name, `Reference ${index + 1}`, palette.bg, palette.accent),
      title: `${id.common_name} · 演示参考 ${index + 1}`,
      source: "wikimedia_commons" as const,
      page_url: "https://commons.wikimedia.org/",
    }));
    const images = id.scientific_name === "Monstera deliciosa"
      ? [...structuredClone(DEMO_MONSTERA_PHOTOS), simulatedImages[2]] : simulatedImages;
    id.verification.reference_images = images;
    id.verification.reference_image_url = images[0].url;
    id.verification.reference_source = images[0].source;
    id.verification.reference_title = images[0].title;
  }
  cloned.pipeline_trace.push(
    {
      step: "wikipedia_decide",
      status: cloned.status === "identified" ? "ok" : "skipped",
      duration_ms: 0,
      detail: cloned.status === "identified"
        ? "MOCK_MODE：模拟 Wiki、iNaturalist 与 Commons 同轮并发；未调用真实 API。"
        : "MOCK_MODE：当前需要补拍，跳过外部查询。",
    },
    {
      step: "wikipedia_enrich",
      status: "skipped",
      duration_ms: 0,
      detail: "MOCK_MODE：未实际查询 Wikipedia。",
    },
    {
      step: "commons_images",
      status: cloned.status === "identified" ? "ok" : "skipped",
      duration_ms: 0,
      detail: "MOCK_MODE：模拟 Commons 独立搜图及视觉审核、与正文并发；展示演示图，未实际请求图库或审核模型。",
    },
  );
  const skillSelection = mockSkillPlan(cloned.identification?.category);
  cloned.pipeline_trace.unshift(...skillSelection.trace);
  if (skillSelection.skills.length > 0) {
    cloned.active_skills = skillSelection.skills;
  }

  if (input.previousAnalysis && scenario !== "needs_more_info") {
    cloned.reply_markdown = `> 🔄 **二次补拍复核完成**：已结合您新补充的观察照片与说明，置信度提升至 ${Math.round((cloned.identification?.confidence ?? 0.9) * 100)}%。\n\n${cloned.reply_markdown}`;
  }

  const modelSpec = resolveModelSpec(input.model, {
    thinkingLevel: input.thinkingLevel,
  });
  const traceId = createTraceId();
  const rootSpanId = createSpanId();
  const turn1SpanId = createSpanId();
  const turn2SpanId = createSpanId();
  const startedAt = new Date().toISOString();
  const cat = cloned.identification?.category ?? "plant";
  const sci = cloned.identification?.scientific_name || cloned.identification?.common_name || "Specimen";

  if (cloned.usage) {
    cloned.usage = { ...cloned.usage, context_window: modelSpec.contextWindow };
  }

  const mockSpans: TraceSpan[] = [
    {
      trace_id: traceId,
      span_id: rootSpanId,
      name: "agent.identify",
      kind: "agent",
      status: "ok",
      started_at: startedAt,
      start_offset_ms: 0,
      duration_ms: 1180,
      detail: "MOCK_MODE：模拟端到端闭环 Agent 执行（含并发工具与验证器）。",
      usage: cloned.usage,
      attributes: {
        mock: true,
        profile: "identify",
        model: modelSpec.id,
        thinking_level: modelSpec.thinkingLevel,
      },
    },
    {
      trace_id: traceId,
      span_id: createSpanId(),
      parent_span_id: rootSpanId,
      name: "agent.skill_catalog",
      kind: "agent",
      status: "ok",
      started_at: startedAt,
      start_offset_ms: 5,
      duration_ms: 0,
      detail: skillSelection.trace[0]?.detail ?? "MOCK_MODE：披露 Skill 目录。",
      output: { profile: "identify", allowed_tools: [...TOOL_PROFILES.identify.allowedTools] },
    },
    {
      trace_id: traceId,
      span_id: turn1SpanId,
      parent_span_id: rootSpanId,
      name: "llm.turn.1",
      kind: "llm",
      status: "ok",
      started_at: startedAt,
      start_offset_ms: 20,
      duration_ms: 280,
      round: 1,
      detail: `MOCK_MODE：第 1 轮推理决定读取 ${cat} 领域 Skill 规范。`,
      input: { round: 1, allow_tools: true, image_count: input.images.length },
      output: { tool_calls_requested: [{ name: "read_skill" }] },
    },
    {
      trace_id: traceId,
      span_id: createSpanId(),
      parent_span_id: turn1SpanId,
      name: "tool.read_skill",
      kind: "tool",
      status: skillSelection.skills.length > 0 ? "ok" : "skipped",
      started_at: startedAt,
      start_offset_ms: 300,
      duration_ms: 12,
      round: 1,
      detail: skillSelection.trace[1]?.detail ?? "MOCK_MODE：读取领域 Skill。",
      input: { skill_id: cat, reason: "识别图像类群并加载专业辨识规范" },
      output: { skill_id: cat, loaded: skillSelection.skills.length > 0 },
    },
    {
      trace_id: traceId,
      span_id: turn2SpanId,
      parent_span_id: rootSpanId,
      name: "llm.turn.2",
      kind: "llm",
      status: "ok",
      started_at: startedAt,
      start_offset_ms: 320,
      duration_ms: 360,
      round: 2,
      detail: "MOCK_MODE：第 2 轮并发调用权威分类库与保护名录工具核验候选物种。",
      input: { round: 2, loaded_skills: skillSelection.skills.map((s) => s.id) },
      output: { tool_calls_requested: [{ name: "verify_inaturalist" }, { name: "lookup_conservation" }] },
    },
    {
      trace_id: traceId,
      span_id: createSpanId(),
      parent_span_id: turn2SpanId,
      name: "tool.verify_inaturalist",
      kind: "tool",
      status: cloned.status === "identified" ? "ok" : "skipped",
      started_at: startedAt,
      start_offset_ms: 685,
      duration_ms: 210,
      round: 2,
      cache_hit: true,
      detail: `MOCK_MODE：核验 ${sci} 分类链与观测记录（模拟并发执行）。`,
      input: { query: sci, category_hint: cat },
      output: {
        verified: cloned.status === "identified",
        taxon_id: cloned.identification?.verification.taxon_id ?? null,
      },
    },
    {
      trace_id: traceId,
      span_id: createSpanId(),
      parent_span_id: turn2SpanId,
      name: "tool.lookup_conservation",
      kind: "tool",
      status: cloned.status === "identified" ? "ok" : "skipped",
      started_at: startedAt,
      start_offset_ms: 685,
      duration_ms: 18,
      round: 2,
      detail: "MOCK_MODE：核对本地国家保护名录快照与全球 IUCN 评级。",
      input: { scientific_name: sci, category: cat },
      output: { checked: true },
    },
    {
      trace_id: traceId,
      span_id: createSpanId(),
      parent_span_id: rootSpanId,
      name: "llm.turn.3",
      kind: "llm",
      status: "ok",
      started_at: startedAt,
      start_offset_ms: 900,
      duration_ms: 240,
      round: 3,
      detail: "MOCK_MODE：整合工具证据生成最终结构化识别报告。",
      usage: cloned.usage,
      output: { status: cloned.status, finish_reason: "STOP" },
    },
    {
      trace_id: traceId,
      span_id: createSpanId(),
      parent_span_id: rootSpanId,
      name: "verifier.schema_and_safety",
      kind: "verifier",
      status: "ok",
      started_at: startedAt,
      start_offset_ms: 1145,
      duration_ms: 18,
      detail: "MOCK_MODE：JSON Schema、置信度门槛与领域安全红线校验通过。",
      output: { valid: true, issues: [] },
    },
  ];

  cloned.trace_id = traceId;
  cloned.trace_spans = mockSpans;
  cloned.cumulative_usage = cloned.usage;
  cloned.model = modelSpec.id;
  cloned.thinking_level = modelSpec.thinkingLevel;

  return cloned;
}

export async function emitMockIdentifySse(
  input: IdentifyRequest,
  emit: AgentEventListener,
  signal?: AbortSignal,
): Promise<void> {
  const result = resolveMockIdentifyResponse(input);
  const traceId = result.trace_id ?? createTraceId();
  const spans = result.trace_spans ?? [];
  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const t = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => {
        clearTimeout(t);
        resolve();
      }, { once: true });
    });

  const modelSpec = resolveModelSpec(input.model, {
    thinkingLevel: input.thinkingLevel,
  });
  emit({
    type: "run_start",
    trace_id: traceId,
    profile: "identify",
    model: modelSpec.id,
    started_at: new Date().toISOString(),
    allowed_tools: [...TOOL_PROFILES.identify.allowedTools],
    skill_count: listSkillMetadata().length,
  });

  if (result.thinking_summary) {
    emit({
      type: "thought_delta",
      trace_id: traceId,
      span_id: spans[1]?.span_id ?? createSpanId(),
      round: 1,
      delta: result.thinking_summary,
    });
  }
  await wait(80);
  if (signal?.aborted) return;

  for (const span of spans.filter((s) => s.kind === "tool")) {
    const toolName = span.name.replace(/^tool\./, "");
    emit({
      type: "tool_call",
      trace_id: traceId,
      span_id: span.span_id,
      parent_span_id: span.parent_span_id,
      round: span.round ?? 1,
      tool: toolName,
      input: span.input ?? {},
      started_at: span.started_at,
      start_offset_ms: span.start_offset_ms,
    });
    await wait(60);
    if (signal?.aborted) return;
    emit({
      type: "tool_result",
      trace_id: traceId,
      span_id: span.span_id,
      parent_span_id: span.parent_span_id,
      round: span.round ?? 1,
      tool: toolName,
      status: span.status,
      duration_ms: span.duration_ms,
      detail: span.detail,
      output: span.output,
      cache_hit: span.cache_hit,
    });
  }

  const finalTurnSpanId =
    spans.find((s) => s.name === "llm.turn.3")?.span_id ?? createSpanId();
  const mockJsonStream = JSON.stringify({
    status: result.status,
    reply_markdown: result.reply_markdown,
    clarification_questions: result.clarification_questions,
    identification: result.identification,
  });
  const chunkSize = Math.max(48, Math.ceil(mockJsonStream.length / 18));
  for (let offset = 0; offset < mockJsonStream.length; offset += chunkSize) {
    if (signal?.aborted) return;
    emit({
      type: "answer_delta",
      trace_id: traceId,
      span_id: finalTurnSpanId,
      round: 3,
      delta: mockJsonStream.slice(offset, offset + chunkSize),
    });
    await wait(20);
  }

  const verifierSpan = spans.find((s) => s.kind === "verifier");
  if (verifierSpan) {
    emit({
      type: "verifier_check",
      trace_id: traceId,
      span_id: verifierSpan.span_id,
      parent_span_id: verifierSpan.parent_span_id,
      name: verifierSpan.name,
      status: verifierSpan.status,
      duration_ms: verifierSpan.duration_ms,
      detail: verifierSpan.detail,
      issues: [],
    });
  }

  emit({
    type: "final_result",
    trace_id: traceId,
    kind: "identify",
    data: result,
  });
}

export function resolveMockChatResponse(input: ChatRequest): AgentChatResponse {
  const lastUserMessage = [...input.messages]
    .reverse()
    .find((m) => m.role === "user");
  const lastQuestion = lastUserMessage?.content.trim() ?? "";
  const attachedPhotoCount = lastUserMessage?.images?.length ?? 0;
  const specimenImageCount = input.identificationContext?.images?.length ?? 0;
  const chatImages = input.messages.reduce(
    (sum, m) => sum + (m.images?.length ?? 0),
    0,
  );
  const totalImages = specimenImageCount + chatImages;
  const speciesName =
    input.identificationContext?.identification?.common_name ?? "该自然样本";
  const isFungi =
    input.identificationContext?.identification?.category === "fungi";

  const skillSelection = mockSkillPlan(input.identificationContext?.identification?.category);

  const photoLead =
    attachedPhotoCount > 0
      ? specimenImageCount > 0
        ? `已将您新上传的 **${attachedPhotoCount} 张照片**（未读取拍摄时间与位置信息）与本轮最初识别的 **${specimenImageCount} 张原始样本照片**进行特征比对。`
        : `已收到您在对话中附带的 **${attachedPhotoCount} 张照片**（仅用于形态观察，未读取拍摄时间与位置信息）。`
      : "";
  const questionSnippet = lastQuestion
    ? `「${lastQuestion.slice(0, 60)}」`
    : "您补充的照片细节";

  const reply = isFungi
    ? [
        `${photoLead ? `${photoLead}\n\n` : ""}关于 **${speciesName}**，针对${questionSnippet}：`,
        "",
        "1. **野外辨识核心**：请重点对比菌褶是否离生、孢子印颜色以及菌柄基部有无苞状菌托；千万不要仅凭菌盖颜色鲜艳与否判断毒性。",
        "2. **安全处置原则**：若怀疑有人或宠物误食任何野生真菌，请立刻保留剩余样本拍照并携往急诊科就医，切勿自行催吐拖延时间。",
      ].join("\n")
    : [
        `${photoLead ? `${photoLead}\n\n` : ""}针对 **${speciesName}** 与${questionSnippet}：`,
        "",
        "1. **形态与环境**：建议结合叶背纹理、花果周期与光照湿度观察，在不同生长阶段表现会略有差异。",
        "2. **安全与养护**：若在室内摆放在宠物可触及区域，建议垫高放置或移至宠物无法啃咬的明亮散射光处。",
      ].join("\n");

  const promptTokens =
    980 +
    input.messages.length * 165 +
    totalImages * 258 +
    skillSelection.estimatedTokens;
  const thoughtsTokens = 620;
  const candidatesTokens = 280;

  const modelSpec = resolveModelSpec(input.model, {
    thinkingLevel: input.thinkingLevel,
  });
  const usage = {
    prompt_tokens: promptTokens,
    candidates_tokens: candidatesTokens,
    thoughts_tokens: thoughtsTokens,
    total_tokens: promptTokens + candidatesTokens + thoughtsTokens,
    context_window: modelSpec.contextWindow,
    estimated: false,
  };
  const traceId = createTraceId();
  const rootSpanId = createSpanId();
  const turn1Id = createSpanId();
  const startedAt = new Date().toISOString();
  const chatSpans: TraceSpan[] = [
    {
      trace_id: traceId,
      span_id: rootSpanId,
      name: "agent.chat",
      kind: "agent",
      status: "ok",
      started_at: startedAt,
      start_offset_ms: 0,
      duration_ms: 440,
      detail: "MOCK_MODE：模拟专家追问闭环执行。",
      usage,
      attributes: {
        mock: true,
        profile: "chat",
        model: modelSpec.id,
        thinking_level: modelSpec.thinkingLevel,
      },
    },
    {
      trace_id: traceId,
      span_id: turn1Id,
      parent_span_id: rootSpanId,
      name: "llm.turn.1",
      kind: "llm",
      status: "ok",
      started_at: startedAt,
      start_offset_ms: 10,
      duration_ms: 420,
      round: 1,
      detail: "MOCK_MODE 已开启：返回多轮专家对话模拟回复。",
      usage,
      output: { finish_reason: "STOP", answer_chars: reply.length },
    },
  ];

  return {
    reply_markdown: reply,
    thinking_summary:
      "MOCK_MODE 专家思考摘要：已读取当前物种上下文及具体注意事项，结合常见误区与实操建议组织结构化答复。",
    pipeline_trace: [
      ...skillSelection.trace,
      {
        step: "gemma_chat",
        status: "ok",
        duration_ms: 420,
        detail: "MOCK_MODE 已开启：返回多轮专家对话模拟回复。",
      },
    ],
    trace_id: traceId,
    trace_spans: chatSpans,
    active_skills:
      skillSelection.skills.length > 0 ? skillSelection.skills : undefined,
    usage,
    cumulative_usage: usage,
    model: modelSpec.id,
    thinking_level: modelSpec.thinkingLevel,
  };
}

export async function emitMockChatSse(
  input: ChatRequest,
  emit: AgentEventListener,
  signal?: AbortSignal,
): Promise<void> {
  const result = resolveMockChatResponse(input);
  const traceId = result.trace_id ?? createTraceId();
  const turnSpanId = result.trace_spans?.[1]?.span_id ?? createSpanId();
  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const t = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
    });

  const modelSpec = resolveModelSpec(input.model, {
    thinkingLevel: input.thinkingLevel,
  });
  emit({
    type: "run_start",
    trace_id: traceId,
    profile: "chat",
    model: modelSpec.id,
    started_at: new Date().toISOString(),
    allowed_tools: [...TOOL_PROFILES.chat.allowedTools],
    skill_count: listSkillMetadata().length,
  });
  if (signal?.aborted) return;
  if (result.thinking_summary) {
    emit({
      type: "thought_delta",
      trace_id: traceId,
      span_id: turnSpanId,
      round: 1,
      delta: result.thinking_summary,
    });
    await wait(40);
  }

  const chars = Array.from(result.reply_markdown);
  const step = Math.max(8, Math.ceil(chars.length / 18));
  for (let i = 0; i < chars.length; i += step) {
    if (signal?.aborted) return;
    emit({
      type: "answer_delta",
      trace_id: traceId,
      span_id: turnSpanId,
      round: 1,
      delta: chars.slice(i, i + step).join(""),
    });
    await wait(20);
  }

  emit({
    type: "final_result",
    trace_id: traceId,
    kind: "chat",
    data: result,
  });
}
