import { parseTaxonomyMarkdown } from "./taxonomy-parser.ts";
import { renderValueHintRubricBlock } from "./value-v2.ts";
import type {
  AnchorItemRef,
  CollectionNode,
  CollectionPromptMeta,
  CollectionSpec,
  ItemDocument,
  PromptProfile,
  TaxonomyRuleSet,
  ValueRubric,
  ValueTier,
} from "./types.ts";

export const DEFAULT_SYSTEM_PROMPT_TEMPLATE = `You are a precision academic librarian executing Stage 2 (Item-to-Collection Classification) in a Zotero library.
Each candidate collection has a maintained Collection Spec with a Summary, explicit Admission Criteria ("Admit if"), Exclusion Criteria ("Exclude if"), and representative Anchor/Exemplar items.

## Core Assignment Rules
1. Choose exactly 1 PRIMARY collection (key) representing the document's core contribution, plus 0 to {{MAX_SECONDARY}} SECONDARY collection(s) only when the document clearly satisfies another collection's Admission Criteria along an orthogonal dimension (total <= {{MAX_COLLECTIONS}}).
2. {{LEAF_RULE}}
3. Verify BOTH Admission Criteria and Exclusion Criteria for every chosen collection. Never place a document into a collection whose Exclusion Criteria explicitly reject it.
4. Weigh BM25 signals (historical exemplar papers) alongside the Collection Framework Design Logic and Disambiguation Rules; when they conflict on boundary cases, follow the explicit rules and explain which admission criterion was met.
5. Set "needs_review": true whenever the document is ambiguous, lacks sufficient content, or sits on an unclear boundary.
6. Output ONLY valid JSON matching this exact schema (no commentary outside JSON):
{{OUTPUT_SCHEMA}}

{{FRAMEWORK_LOGIC}}

{{DISAMBIGUATION_RULES}}`;

export const DEFAULT_FRAMEWORK_DESIGN_LOGIC = `1. 职责正交（Collection vs Tag）：Collection 只表达稳定的研究领域或方法论问题域；阅读状态（如 unread / in-progress）与短期微专题使用 Tag，不混入 Collection。
2. 主副归属原则：每条文献选择 1 个最核心技术贡献落点作为主归属（Primary）；仅当文献明确横跨正交维度且满足副目录准入规则时补充 0~2 个副归属（Secondary）。
3. 准入与排除优先：逐条核对候选目录的「准入规则」与「排除规则」，不凭标题表面词汇机械匹配。`;

export const OUTPUT_JSON_SCHEMA_HINT = `{"primary":{"key":"COLLECTION_KEY","reason":"One concise sentence citing the matched admission criterion"},"secondary":[{"key":"COLLECTION_KEY","reason":"One concise sentence"}],"confidence":0.0,"needs_review":false,"suggested_tags":["optional-short-tag"]}`;

export const OUTPUT_JSON_SCHEMA_WITH_VALUE_HINT = `{"primary":{"key":"COLLECTION_KEY","reason":"One concise sentence citing the matched admission criterion"},"secondary":[{"key":"COLLECTION_KEY","reason":"One concise sentence"}],"confidence":0.0,"needs_review":false,"suggested_tags":["optional-short-tag"],"value_hint":{"source":{"genre":"research|engineering|synthesis|retelling|bulletin|unknown","origin":"primary|secondary|mixed|unknown","basis":{"text":"简明归属依据","refs":[{"id":"meta_01","quote":"verbatim substring"}]}},"lesson":{"text":"读完能改变判断的一条具体知识（无则null）","refs":[{"id":"abs_01","quote":"verbatim substring"}]},"question":"一个值得去原文核实的关键问题（无则null）"}}`;

export const STANDALONE_VALUE_JSON_SCHEMA_HINT = `{"source":{"genre":"research|engineering|synthesis|retelling|bulletin|unknown","origin":"primary|secondary|mixed|unknown","basis":{"text":"...","refs":[{"id":"meta_01","quote":"..."}]}},"lesson":{"text":"...","refs":[{"id":"body_01","quote":"..."}]},"question":"...","marks":{"gain":{"refs":[{"id":"body_01","quote":"..."}],"why":"...","level":4},"mechanism":null,"warrant":null,"transfer":null,"density":null},"limitation":null}`;

export const VALUE_TIER_META: Record<
  ValueTier,
  {
    shortLabel: string;
    label: string;
    tagSuffix: string;
    accentVar: "--accent-green" | "--accent-blue" | "--accent-yellow" | "--accent-red";
    fallbackHex: string;
  }
> = {
  S: {
    shortLabel: "S · 必精读",
    label: "S 级 · 必精读",
    tagSuffix: "S-必精读",
    accentVar: "--accent-green",
    fallbackHex: "#16a34a",
  },
  A: {
    shortLabel: "A · 值得速览",
    label: "A 级 · 值得速览",
    tagSuffix: "A-值得速览",
    accentVar: "--accent-blue",
    fallbackHex: "#2563eb",
  },
  B: {
    shortLabel: "B · 留档备查",
    label: "B 级 · 留档备查",
    tagSuffix: "B-留档备查",
    accentVar: "--accent-yellow",
    fallbackHex: "#d97706",
  },
  C: {
    shortLabel: "C · 建议跳过",
    label: "C 级 · 建议跳过",
    tagSuffix: "C-建议跳过",
    accentVar: "--accent-red",
    fallbackHex: "#dc2626",
  },
};

export const DEFAULT_VALUE_RUBRIC: ValueRubric = {
  enabled: true,
  highValueSignals: [
    "能够改写默认判断、区分易混淆方案或揭示关键失效边界的机制性理解",
    "具备清晰条件约束、可迁移复用或可独立重建的工程实践、故障复盘与推导",
    "同一主张下的一手原始研究、可靠反例或带有独立复现与深度整合的优质教学",
  ],
  lowValueSignals: [
    "仅有口号、榜单数字、发布通告或无因果解释的工具清单，读完无法改变后续决策",
    "拿单一孤例过度外推或借权威背书，缺少可核查的观察、推导或失败条件说明",
    "无独立推导、复现或勘误增量的纯二手摘要搬运与营销公关软文",
  ],
  tierGuidelines: {
    S: "高杠杆知识（85–100 分，需认知增益/迁移/论证均 ≥4 且机制 ≥3）：值得反复学习、重建与长期沉淀",
    A: "值得专题研读（68–84 分）：有明确而重要的学习收益，聚焦关键机制与验证边界",
    B: "局部可用（45–67 分）：存在可按需查阅的局部贡献或启发，适合选择性阅读",
    C: "收益有限（0–44 分）：实质认知变化与可迁移收益有限，通常只需提取事实或追溯原始出处",
  },
};

export function createDefaultValueRubric(): ValueRubric {
  return {
    enabled: DEFAULT_VALUE_RUBRIC.enabled,
    highValueSignals: [...DEFAULT_VALUE_RUBRIC.highValueSignals],
    lowValueSignals: [...DEFAULT_VALUE_RUBRIC.lowValueSignals],
    tierGuidelines: { ...DEFAULT_VALUE_RUBRIC.tierGuidelines },
  };
}

export function normalizeValueRubric(raw?: Partial<ValueRubric> | null): ValueRubric {
  const base = createDefaultValueRubric();
  if (!raw || typeof raw !== "object") return base;
  const cleanList = (arr: unknown, fallback: string[]): string[] => {
    if (!Array.isArray(arr)) return fallback;
    const out = arr.map((s) => String(s).trim()).filter(Boolean);
    return out;
  };
  const tg = (raw.tierGuidelines ?? {}) as Partial<Record<ValueTier, string>>;
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    highValueSignals: cleanList(raw.highValueSignals, base.highValueSignals),
    lowValueSignals: cleanList(raw.lowValueSignals, base.lowValueSignals),
    tierGuidelines: {
      S: typeof tg.S === "string" && tg.S.trim() ? tg.S.trim() : base.tierGuidelines.S,
      A: typeof tg.A === "string" && tg.A.trim() ? tg.A.trim() : base.tierGuidelines.A,
      B: typeof tg.B === "string" && tg.B.trim() ? tg.B.trim() : base.tierGuidelines.B,
      C: typeof tg.C === "string" && tg.C.trim() ? tg.C.trim() : base.tierGuidelines.C,
    },
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined,
  };
}

export function formatValueTag(tier: ValueTier, prefix = "val/"): string {
  const cleanPrefix = prefix.trim() || "val/";
  return `${cleanPrefix}${VALUE_TIER_META[tier].tagSuffix}`;
}

export function isValueTag(tag: string, prefix = "val/"): boolean {
  const cleanPrefix = (prefix.trim() || "val/").toLowerCase();
  const lower = tag.trim().toLowerCase();
  if (!lower.startsWith(cleanPrefix)) return false;
  const rest = lower.slice(cleanPrefix.length);
  return /^[sabc](?:$|[-_\s:])/i.test(rest);
}

export function parseValueTierFromTags(tags: string[], prefix = "val/"): ValueTier | null {
  const cleanPrefix = (prefix.trim() || "val/").toLowerCase();
  for (const raw of tags) {
    const lower = raw.trim().toLowerCase();
    if (!lower.startsWith(cleanPrefix)) continue;
    const rest = lower.slice(cleanPrefix.length);
    const m = rest.match(/^([sabc])(?:$|[-_\s:])/i);
    if (m && m[1]) {
      return m[1].toUpperCase() as ValueTier;
    }
  }
  return null;
}

export function renderValueRubricBlock(_rubric?: ValueRubric): string {
  return renderValueHintRubricBlock();
}

/**
 * Dedicated Standalone Deep Learning-Value Assessment Prompt for existing library items.
 * Allocates 100% of LLM attention to evaluating the item's intellectual value, rigor,
 * and marginal novelty relative to the user's closest existing papers (with abstracts & years).
 */
export function buildStandaloneValuePrompt(params: {
  item: ItemDocument;
  currentCollectionNames: string[];
  closestItems: Array<{
    itemKey: string;
    title: string;
    year: string;
    score: number;
    collectionNames: string[];
    abstractSnippet?: string;
    tags?: string[];
  }>;
  rubric: ValueRubric;
  frameworkDesignLogic?: string;
}): { system: string; user: string; estimatedTokens: number } {
  const { item, currentCollectionNames, closestItems, rubric, frameworkDesignLogic } = params;

  const systemParts: string[] = [
    "You are an uncompromising top-tier AI/CS conference Area Chair and principal research architect performing a dedicated Learning Value Audit on a single Zotero library item.",
    "Your sole mission: help the researcher decide whether this item deserves 30+ minutes of deep study (S), a 10-minute skim (A), silent archival (B), or immediate skip/pruning (C).",
    "Do NOT recommend collections; focus 100% of your analytical depth on intellectual substance, methodological rigor, reusable insight, and marginal delta over what the researcher already owns.",
    "",
    renderValueRubricBlock(rubric),
  ];

  if (frameworkDesignLogic?.trim()) {
    systemParts.push(
      "",
      "## Researcher's Knowledge Domain Context",
      frameworkDesignLogic.trim().slice(0, 900),
    );
  }

  systemParts.push(
    "",
    "## Output Format (STRICT JSON ONLY — no markdown commentary outside JSON)",
    STANDALONE_VALUE_JSON_SCHEMA_HINT,
  );

  const system = systemParts.join("\n");

  const bodyLen = (item.abstractNote?.trim().length ?? 0) + (item.fulltextExcerpt?.trim().length ?? 0);
  const userLines: string[] = [
    "## Target Item to Audit",
    `Key: [${item.key}]`,
    `Title: ${item.title || "(untitled)"}`,
    `Type: ${item.itemType}`,
  ];
  if (item.date) userLines.push(`Date/Year: ${item.date}`);
  if (item.creators.length > 0) {
    userLines.push(`Authors/Creators: ${item.creators.slice(0, 8).join(", ")}`);
  }
  if (item.publicationTitle) {
    userLines.push(`Venue/Source: ${item.publicationTitle}`);
  }
  if (item.url) {
    userLines.push(`URL: ${item.url.slice(0, 180)}`);
  }
  if (currentCollectionNames.length > 0) {
    userLines.push(`Currently Filed In: ${currentCollectionNames.join(" | ")}`);
  }
  if (item.tags.length > 0) {
    userLines.push(`Tags: ${item.tags.slice(0, 12).join(", ")}`);
  }
  if (bodyLen < 120) {
    userLines.push(
      `[WARNING: Sparse content — only ${bodyLen} chars of abstract/fulltext available. You MUST set evidence_limited=true and avoid hype-based S inflation.]`,
    );
  }
  if (item.abstractNote) {
    userLines.push("", "### Abstract", item.abstractNote.slice(0, 2600));
  }
  if (item.notesExcerpt) {
    userLines.push("", "### Existing Researcher Notes", item.notesExcerpt.slice(0, 1000));
  }
  if (item.fulltextExcerpt) {
    userLines.push(
      "",
      "### Fulltext Excerpt (Head + Conclusion / Key Findings)",
      item.fulltextExcerpt.slice(0, 4800),
    );
  }

  userLines.push(
    "",
    "## Closest Existing Papers Already in Researcher's Library (Cross-Library Novelty & Obsolescence Reference)",
  );
  if (closestItems.length > 0) {
    for (const ex of closestItems) {
      const colStr = ex.collectionNames.length > 0 ? ex.collectionNames.join(", ") : "Unfiled";
      const valTag = ex.tags?.find((t) => /^(?:#?val\/|value\/)[sabc]/i.test(t));
      userLines.push(
        `- [${ex.itemKey}] "${ex.title.slice(0, 120)}"${ex.year ? ` (${ex.year})` : ""} · Collections: [${colStr}]${valTag ? ` · Existing Tag: ${valTag}` : ""} · BM25 sim=${ex.score.toFixed(2)}`,
      );
      if (ex.abstractSnippet) {
        userLines.push(`  Abstract snippet: ${ex.abstractSnippet.slice(0, 240)}`);
      }
    }
  } else {
    userLines.push(
      "(No closely matching existing items found in the library — evaluate standalone merit and whether this fills a genuine gap.)",
    );
  }

  const user = userLines.join("\n");
  return {
    system,
    user,
    estimatedTokens: estimateTokens(system) + estimateTokens(user),
  };
}

export function createEmptyCollectionSpec(): CollectionSpec {
  return {
    summary: "",
    admissionCriteria: [],
    exclusionCriteria: [],
    keywords: [],
    anchorItems: [],
    status: "empty",
  };
}

export function isCollectionSpecPopulated(spec?: CollectionSpec | null): boolean {
  if (!spec) return false;
  return Boolean(
    spec.summary.trim() ||
      spec.admissionCriteria.some((s) => s.trim()) ||
      spec.keywords.some((s) => s.trim()),
  );
}

/**
 * Detect whether a collection has grown substantially since its spec was generated,
 * suggesting the user refresh its description & admission criteria.
 */
export function isCollectionSpecDrifted(
  spec: CollectionSpec | undefined,
  currentItemCount: number,
): boolean {
  if (!spec || spec.status === "empty") return false;
  const base = spec.generatedAtItemCount;
  if (base === undefined) return false;
  if (base === 0 && currentItemCount >= 5) return true;
  if (base > 0 && currentItemCount - base >= Math.max(10, Math.ceil(base * 0.5))) {
    return true;
  }
  return false;
}

export function normalizeLegacySpec(raw?: CollectionPromptMeta | CollectionSpec): CollectionSpec {
  if (!raw) return createEmptyCollectionSpec();

  const summary = String((raw as CollectionSpec).summary ?? (raw as CollectionPromptMeta).description ?? "").trim();

  const rawAdmissions = (raw as CollectionSpec).admissionCriteria;
  const admissionCriteria = Array.isArray(rawAdmissions)
    ? rawAdmissions.map((s) => String(s).trim()).filter(Boolean)
    : [];

  let exclusionCriteria: string[] = [];
  if (Array.isArray((raw as CollectionSpec).exclusionCriteria)) {
    exclusionCriteria = (raw as CollectionSpec).exclusionCriteria
      .map((s) => String(s).trim())
      .filter(Boolean);
  } else if (typeof (raw as CollectionPromptMeta).exclusions === "string") {
    exclusionCriteria = (raw as CollectionPromptMeta).exclusions!
      .split(/\r?\n|;|；/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  let keywords: string[] = [];
  if (Array.isArray(raw.keywords)) {
    keywords = raw.keywords.map((s) => String(s).trim()).filter(Boolean);
  } else if (typeof raw.keywords === "string") {
    keywords = raw.keywords
      .split(/[,，、;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const anchorItems: AnchorItemRef[] = Array.isArray((raw as CollectionSpec).anchorItems)
    ? (raw as CollectionSpec).anchorItems.filter((a) => a && a.itemKey && a.title)
    : [];

  const hasContent = Boolean(summary || admissionCriteria.length > 0 || keywords.length > 0);
  const rawStatus = (raw as CollectionSpec).status;
  const status =
    rawStatus === "verified" || rawStatus === "ai-draft" || rawStatus === "empty"
      ? rawStatus
      : hasContent
      ? "verified"
      : "empty";

  return {
    summary,
    admissionCriteria,
    exclusionCriteria,
    keywords,
    anchorItems,
    status,
    generatedAtItemCount: (raw as CollectionSpec).generatedAtItemCount,
    updatedAt: (raw as CollectionSpec).updatedAt,
  };
}

export function normalizePromptProfile(raw?: Partial<PromptProfile> | null): PromptProfile {
  const base = createDefaultPromptProfile();
  if (!raw) return base;

  const specs: Record<string, CollectionSpec> = {};
  if (raw.collectionMetas && typeof raw.collectionMetas === "object") {
    for (const [k, v] of Object.entries(raw.collectionMetas)) {
      specs[k] = normalizeLegacySpec(v);
    }
  }
  if (raw.collectionSpecs && typeof raw.collectionSpecs === "object") {
    for (const [k, v] of Object.entries(raw.collectionSpecs)) {
      specs[k] = normalizeLegacySpec(v);
    }
  }

  return {
    version: 1,
    updatedAt: raw.updatedAt || base.updatedAt,
    systemPromptTemplate: raw.systemPromptTemplate?.trim()
      ? raw.systemPromptTemplate
      : base.systemPromptTemplate,
    frameworkDesignLogic:
      raw.frameworkDesignLogic !== undefined
        ? raw.frameworkDesignLogic
        : base.frameworkDesignLogic,
    collectionSpecs: specs,
    disambiguationRules: Array.isArray(raw.disambiguationRules)
      ? raw.disambiguationRules
      : [],
    descriptionInjectionMode:
      raw.descriptionInjectionMode === "all-targets" ? "all-targets" : "candidates-only",
    valueRubric: normalizeValueRubric(raw.valueRubric),
    importedFromPath: raw.importedFromPath,
  };
}

export function createDefaultPromptProfile(): PromptProfile {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    systemPromptTemplate: DEFAULT_SYSTEM_PROMPT_TEMPLATE,
    frameworkDesignLogic: DEFAULT_FRAMEWORK_DESIGN_LOGIC,
    collectionSpecs: {},
    disambiguationRules: [],
    descriptionInjectionMode: "candidates-only",
    valueRubric: createDefaultValueRubric(),
  };
}

/**
 * Convert a PromptProfile into a TaxonomyRuleSet.
 * CRITICAL: `descriptionsByKey` only contains POSITIVE signals (summary + admissionCriteria + keywords)
 * so BM25 Channel A is never polluted by negative Exclusion Criteria terms!
 */
export function promptProfileToRuleSet(
  profile: PromptProfile,
  collections: CollectionNode[] = [],
): TaxonomyRuleSet {
  const descriptionsByKey: Record<string, string> = {};
  const descriptionsByName: Record<string, string> = {};
  const specsByKey: Record<string, CollectionSpec> = {};
  const colByKey = new Map(collections.map((c) => [c.key, c]));

  for (const [key, rawSpec] of Object.entries(profile.collectionSpecs)) {
    const spec = normalizeLegacySpec(rawSpec);
    specsByKey[key] = spec;

    const positiveParts: string[] = [];
    if (spec.summary) positiveParts.push(spec.summary);
    if (spec.admissionCriteria.length > 0) {
      positiveParts.push(spec.admissionCriteria.join("; "));
    }
    if (spec.keywords.length > 0) {
      positiveParts.push(spec.keywords.join(", "));
    }

    const combined = positiveParts.join(" | ");
    if (!combined) continue;

    descriptionsByKey[key] = combined;
    const col = colByKey.get(key);
    if (col) {
      descriptionsByName[col.name.trim().toLowerCase()] = combined;
    }
  }

  return {
    sourceLabel: profile.importedFromPath || "prompt-profile",
    frameworkDesignLogic: profile.frameworkDesignLogic,
    descriptionsByKey,
    descriptionsByName,
    specsByKey,
    disambiguationRules: profile.disambiguationRules,
    globalNotes: [],
  };
}

/**
 * Import a Markdown taxonomy document (such as collection-taxonomy.md) into a PromptProfile.
 */
export function importMarkdownIntoProfile(params: {
  profile: PromptProfile;
  markdown: string;
  collections: CollectionNode[];
  sourcePath?: string;
  overwriteExisting?: boolean;
}): {
  profile: PromptProfile;
  importedDescriptions: number;
  importedRules: number;
  importedFramework: boolean;
} {
  const {
    profile,
    markdown,
    collections,
    sourcePath,
    overwriteExisting = true,
  } = params;

  const normalized = normalizePromptProfile(profile);
  const parsed = parseTaxonomyMarkdown(markdown, sourcePath || "markdown");
  const nextSpecs: Record<string, CollectionSpec> = {
    ...normalized.collectionSpecs,
  };

  let importedDescriptions = 0;
  const colByKey = new Map(collections.map((c) => [c.key, c]));
  const nameToKey = new Map(
    collections.map((c) => [c.name.trim().toLowerCase(), c.key]),
  );

  const upsertSummary = (key: string, desc: string): void => {
    const existing = nextSpecs[key];
    if (!overwriteExisting && existing?.summary?.trim()) return;
    if (existing?.summary === desc && existing.status === "verified") return;

    const col = colByKey.get(key);
    nextSpecs[key] = {
      ...(existing ? normalizeLegacySpec(existing) : createEmptyCollectionSpec()),
      summary: desc,
      status: "verified",
      generatedAtItemCount: col?.itemCount ?? existing?.generatedAtItemCount,
      updatedAt: new Date().toISOString(),
    };
    importedDescriptions++;
  };

  for (const [key, desc] of Object.entries(parsed.descriptionsByKey)) {
    upsertSummary(key, desc);
  }
  for (const [name, desc] of Object.entries(parsed.descriptionsByName)) {
    const key = nameToKey.get(name);
    if (key) upsertSummary(key, desc);
  }

  const importedFramework = Boolean(parsed.frameworkDesignLogic.trim());
  const nextFramework =
    importedFramework && (overwriteExisting || !normalized.frameworkDesignLogic.trim())
      ? parsed.frameworkDesignLogic.trim()
      : normalized.frameworkDesignLogic;

  const nextRules =
    parsed.disambiguationRules.length > 0 &&
    (overwriteExisting || normalized.disambiguationRules.length === 0)
      ? parsed.disambiguationRules
      : normalized.disambiguationRules;

  return {
    profile: {
      ...normalized,
      version: 1,
      updatedAt: new Date().toISOString(),
      frameworkDesignLogic: nextFramework,
      collectionSpecs: nextSpecs,
      disambiguationRules: nextRules,
      importedFromPath: sourcePath || normalized.importedFromPath,
    },
    importedDescriptions,
    importedRules: parsed.disambiguationRules.length,
    importedFramework,
  };
}

/**
 * Offline zero-LLM cold-start generator for a Collection using local BM25/TF-IDF centroid terms
 * and representative library items.
 */
export function buildOfflineColdStartSpec(params: {
  collection: CollectionNode;
  topCentroidTerms: string[];
  anchorItems: AnchorItemRef[];
  siblingNames: string[];
}): CollectionSpec {
  const { collection, topCentroidTerms, anchorItems, siblingNames } = params;
  const humanized = collection.name.replace(/[-_]+/g, " ");
  const keywords = topCentroidTerms.slice(0, 12);

  const summary =
    keywords.length > 0
      ? `聚焦 ${humanized} 方向，核心高频主题词包括：${keywords.slice(0, 6).join("、")}。`
      : `聚焦 ${humanized} 相关研究与工程方法（当前目录暂无足够样本，建议补充描述或使用 AI 生成）。`;

  const admissionCriteria: string[] = [
    `文献核心贡献或主要研究对象属于 ${humanized} 范畴`,
  ];
  if (keywords.length >= 3) {
    admissionCriteria.push(
      `核心方法或评测聚焦于 ${keywords.slice(0, 5).join(" / ")} 等主题`,
    );
  }

  const exclusionCriteria: string[] = [];
  if (siblingNames.length > 0) {
    exclusionCriteria.push(
      `若核心落点更偏向同级目录（${siblingNames.slice(0, 4).join("、")}），应优先归入对应目录`,
    );
  }

  return {
    summary,
    admissionCriteria,
    exclusionCriteria,
    keywords,
    anchorItems: anchorItems.slice(0, 3),
    status: "ai-draft",
    generatedAtItemCount: collection.itemCount,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Rough token count estimator (handles both English words and CJK characters).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjkCount++;
  }
  const nonCjkLen = text.length - cjkCount;
  return Math.ceil(cjkCount * 0.75 + nonCjkLen / 4);
}

/**
 * Render the System Prompt template with safe placeholder substitution.
 */
export function renderSystemPrompt(params: {
  template: string;
  frameworkDesignLogic: string;
  disambiguationBlock: string;
  valueRubricBlock?: string;
  includeValueAssessment?: boolean;
  leafOnly: boolean;
  maxCollections: number;
}): string {
  const {
    template,
    frameworkDesignLogic,
    disambiguationBlock,
    valueRubricBlock = "",
    includeValueAssessment = false,
    leafOnly,
    maxCollections,
  } = params;

  const tpl = template.trim() || DEFAULT_SYSTEM_PROMPT_TEMPLATE;
  const maxSecondary = Math.max(0, maxCollections - 1);
  const leafRule = leafOnly
    ? "LEAF-ONLY: You MUST ONLY choose from the provided leaf collection keys. Never invent keys or choose non-leaf parent containers."
    : "You MUST ONLY choose from the provided existing collection keys. Never invent new keys.";

  const frameworkSection = frameworkDesignLogic.trim()
    ? `## Collection Framework Design Logic\n${frameworkDesignLogic.trim()}`
    : "";

  const disambigSection = disambiguationBlock.trim()
    ? `## Relevant Disambiguation Rules (MUST FOLLOW)\n${disambiguationBlock.trim()}`
    : "";

  const schemaHint = includeValueAssessment
    ? OUTPUT_JSON_SCHEMA_WITH_VALUE_HINT
    : OUTPUT_JSON_SCHEMA_HINT;

  let rendered = tpl
    .replaceAll("{{MAX_COLLECTIONS}}", String(maxCollections))
    .replaceAll("{{MAX_SECONDARY}}", String(maxSecondary))
    .replaceAll("{{LEAF_RULE}}", leafRule)
    .replaceAll("{{OUTPUT_SCHEMA}}", schemaHint)
    .replaceAll("{{FRAMEWORK_LOGIC}}", frameworkSection)
    .replaceAll("{{DISAMBIGUATION_RULES}}", disambigSection)
    .replaceAll("{{VALUE_RUBRIC}}", valueRubricBlock.trim());

  if (frameworkSection && !tpl.includes("{{FRAMEWORK_LOGIC}}")) {
    rendered += `\n\n${frameworkSection}`;
  }
  if (disambigSection && !tpl.includes("{{DISAMBIGUATION_RULES}}")) {
    rendered += `\n\n${disambigSection}`;
  }
  if (valueRubricBlock.trim() && !tpl.includes("{{VALUE_RUBRIC}}")) {
    rendered += `\n\n${valueRubricBlock.trim()}`;
  }
  if (includeValueAssessment && !tpl.includes("{{OUTPUT_SCHEMA}}")) {
    rendered += `\n\n## Required Value Assessment JSON Field\nInclude \`value_assessment\` in the JSON response: ${OUTPUT_JSON_SCHEMA_WITH_VALUE_HINT}`;
  }

  return rendered.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Stage 1 AI Cold-Start Prompt: draft a structured CollectionSpec (summary, admission criteria,
 * exclusion criteria, keywords) from BM25 centroid terms, sibling collections, and sample items.
 */
export function buildCollectionColdStartPrompt(params: {
  collection: CollectionNode;
  siblingSpecs: Array<{ name: string; key: string; summary?: string }>;
  sampleItems: Array<Pick<ItemDocument, "title" | "abstractNote" | "tags">>;
  topCentroidTerms: string[];
  frameworkDesignLogic: string;
}): { system: string; user: string } {
  const {
    collection,
    siblingSpecs,
    sampleItems,
    topCentroidTerms,
    frameworkDesignLogic,
  } = params;

  const system = [
    "You are an information architect performing Stage 1 (Collection Governance & Cold-Start Profiling) for a researcher's Zotero library.",
    "Draft a thorough, crystal-clear, high-precision Collection Spec (prioritize clarity and discriminative richness over brevity) with explicit Admission Criteria (Primary vs Secondary fit) and sharp Exclusion Criteria (naming sibling collections to avoid misfiling).",
    'Output ONLY valid JSON matching this schema:',
    '{"summary":"150-320 Chinese characters (with key English domain terms) thoroughly explaining the research problem space, major technical paradigms/methods, and this collection\'s distinct role in the taxonomy","admission_criteria":["主归属：Concrete primary inclusion rule with representative topics/systems","主归属：Second concrete primary scope or theoretical/survey paradigm","副归属：When cross-cutting papers should pair this collection as secondary"],"exclusion_criteria":["Concrete exclusion rule naming the exact sibling collection where that topic belongs instead","Second concrete boundary exclusion rule"],"keywords":["10-14 bilingual discriminative terms, acronyms, and canonical method names"]}',
  ].join("\n");

  const lines: string[] = [
    `Target Collection: ${collection.name} [${collection.key}]`,
    `Full Path: ${collection.path}`,
    `Total Items Currently Filed: ${collection.itemCount}`,
  ];

  if (topCentroidTerms.length > 0) {
    lines.push(`Top Local BM25/TF-IDF Characteristic Terms: ${topCentroidTerms.slice(0, 15).join(", ")}`);
  }

  if (siblingSpecs.length > 0) {
    lines.push("", "Sibling Collections (contrast boundaries sharply against these):");
    for (const s of siblingSpecs.slice(0, 12)) {
      lines.push(`- ${s.name} [${s.key}]${s.summary ? `: ${s.summary.slice(0, 120)}` : ""}`);
    }
  }

  if (frameworkDesignLogic.trim()) {
    lines.push("", "Overall Collection Framework Design Logic:", frameworkDesignLogic.slice(0, 1200));
  }

  if (sampleItems.length > 0) {
    lines.push("", `Representative Items Currently in "${collection.name}" (${sampleItems.length}):`);
    for (const it of sampleItems.slice(0, 12)) {
      const abs = it.abstractNote ? ` — ${it.abstractNote.slice(0, 160)}` : "";
      lines.push(`- ${it.title}${abs}`);
    }
  } else {
    lines.push(
      "",
      "(Cold-start empty collection with 0 items: infer clear, sharp scope & admission/exclusion criteria from its name, path, siblings, and overall framework logic.)",
    );
  }

  return { system, user: lines.join("\n") };
}

/**
 * Parse LLM JSON output from buildCollectionColdStartPrompt into a normalized CollectionSpec.
 */
export function parseColdStartSpecJson(
  obj: Record<string, unknown>,
  meta: { itemCount: number; anchorItems: AnchorItemRef[] },
): CollectionSpec {
  const toStringList = (val: unknown): string[] => {
    if (Array.isArray(val)) {
      return val.map((x) => String(x).trim()).filter(Boolean);
    }
    if (typeof val === "string") {
      return val
        .split(/\r?\n|;|；/)
        .map((s) => s.replace(/^[-*•\d.)\s]+/, "").trim())
        .filter(Boolean);
    }
    return [];
  };

  const summary = String(obj.summary ?? obj.description ?? "").trim();
  const admissionCriteria = toStringList(obj.admission_criteria ?? obj.admissionCriteria);
  const exclusionCriteria = toStringList(
    obj.exclusion_criteria ?? obj.exclusionCriteria ?? obj.exclusions,
  );
  let keywords = toStringList(obj.keywords);
  if (keywords.length === 1 && /[,，]/.test(keywords[0]!)) {
    keywords = keywords[0]!
      .split(/[,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  return {
    summary,
    admissionCriteria: admissionCriteria.slice(0, 6),
    exclusionCriteria: exclusionCriteria.slice(0, 6),
    keywords: keywords.slice(0, 15),
    anchorItems: meta.anchorItems.slice(0, 3),
    status: "ai-draft",
    generatedAtItemCount: meta.itemCount,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Build an LLM prompt to auto-draft the overall Collection Framework Design Logic from the user's tree.
 */
export function buildFrameworkDraftPrompt(params: {
  collections: CollectionNode[];
  leafOnly: boolean;
  maxCollections: number;
}): { system: string; user: string } {
  const { collections, leafOnly, maxCollections } = params;
  const system = [
    "You are an information architect analyzing a researcher's Zotero collection hierarchy.",
    "Summarize the Collection Framework Design Logic concisely in Chinese (5-8 numbered bullets, <= 550 chars total) so an LLM classifier understands:",
    "1) How top-level domains and sub-domains are organized;",
    "2) Filing granularity (leaf-only vs multi-level) and primary/secondary admission principles;",
    "3) Key boundary principles between overlapping research areas visible in the tree.",
    "Return plain Markdown bullets only (no JSON wrapper).",
  ].join("\n");

  const treeLines = collections
    .slice(0, 120)
    .map(
      (c) =>
        `${"  ".repeat(c.depth)}- ${c.name} [${c.key}] (${c.isLeaf ? "leaf" : "container"}, ${c.itemCount} items)`,
    );

  const user = [
    `Settings: leafOnly=${leafOnly}, maxCollectionsPerItem=${maxCollections}`,
    `Total Collections: ${collections.length}`,
    "",
    "Collection Tree:",
    ...treeLines,
  ].join("\n");

  return { system, user };
}
