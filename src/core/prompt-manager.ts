import { parseTaxonomyMarkdown } from "./taxonomy-parser.ts";
import type {
  AnchorItemRef,
  CollectionNode,
  CollectionPromptMeta,
  CollectionSpec,
  ItemDocument,
  PromptProfile,
  TaxonomyRuleSet,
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
  leafOnly: boolean;
  maxCollections: number;
}): string {
  const {
    template,
    frameworkDesignLogic,
    disambiguationBlock,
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

  let rendered = tpl
    .replaceAll("{{MAX_COLLECTIONS}}", String(maxCollections))
    .replaceAll("{{MAX_SECONDARY}}", String(maxSecondary))
    .replaceAll("{{LEAF_RULE}}", leafRule)
    .replaceAll("{{OUTPUT_SCHEMA}}", OUTPUT_JSON_SCHEMA_HINT)
    .replaceAll("{{FRAMEWORK_LOGIC}}", frameworkSection)
    .replaceAll("{{DISAMBIGUATION_RULES}}", disambigSection);

  if (frameworkSection && !tpl.includes("{{FRAMEWORK_LOGIC}}")) {
    rendered += `\n\n${frameworkSection}`;
  }
  if (disambigSection && !tpl.includes("{{DISAMBIGUATION_RULES}}")) {
    rendered += `\n\n${disambigSection}`;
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
