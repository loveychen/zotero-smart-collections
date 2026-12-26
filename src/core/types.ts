import type { ValueEvidence, ValueHint } from "./value-v2.ts";

export type OperationMode = "hybrid-auto" | "confirm-only" | "disabled";

export type RecommendationTier = "auto-filed" | "needs-review" | "bm25-offline";

export type LLMPresetId = "deepseek" | "openai" | "qwen" | "openrouter" | "ollama" | "custom";

export interface CollectionNode {
  id: number;
  key: string;
  name: string;
  parentKey: string | null;
  path: string;
  depth: number;
  isLeaf: boolean;
  itemCount: number;
  libraryID: number;
}

export interface ItemDocument {
  id: number;
  key: string;
  libraryID: number;
  itemType: string;
  title: string;
  abstractNote: string;
  tags: string[];
  creators: string[];
  publicationTitle: string;
  date: string;
  doi?: string;
  url?: string;
  notesExcerpt: string;
  fulltextExcerpt: string;
  collectionKeys: string[];
  dateModified: string;
  /** Structured, sanitized evidence segments for Learning Value System v2 */
  evidence?: ValueEvidence;
  /** Full sanitized non-reference sections for long-document segmented evaluation & bounded agent reading */
  fullSections?: Array<{ index: number; locator: string; text: string }>;
}

export interface DisambiguationRule {
  id: string;
  title: string;
  askFirst: string;
  criteria: string;
  mentionedKeys: string[];
  mentionedNames: string[];
}

export type CollectionSpecStatus = "empty" | "ai-draft" | "verified";

export interface AnchorItemRef {
  itemKey: string;
  title: string;
  year?: string;
}

export interface CollectionSpec {
  /** Core scope definition of what this collection represents */
  summary: string;
  /** Explicit inclusion / admission rules (one rule per entry) */
  admissionCriteria: string[];
  /** Explicit exclusion rules (LLM-only negative boundary; never fed as BM25 positive terms) */
  exclusionCriteria: string[];
  /** Boost keywords / acronyms (feeds both BM25 Channel A and LLM) */
  keywords: string[];
  /** Representative anchor items from this collection */
  anchorItems: AnchorItemRef[];
  /** Governance status for two-stage workflow */
  status: CollectionSpecStatus;
  /** Item count snapshot at last profile generation (used to detect drift) */
  generatedAtItemCount?: number;
  updatedAt?: string;
}

/** @deprecated Legacy v1 shape retained for automatic migration */
export interface CollectionPromptMeta {
  description?: string;
  summary?: string;
  admissionCriteria?: string[];
  exclusionCriteria?: string[];
  keywords?: string | string[];
  exclusions?: string;
  anchorItems?: AnchorItemRef[];
  status?: CollectionSpecStatus;
  generatedAtItemCount?: number;
  updatedAt?: string;
}

export type DescriptionInjectionMode = "candidates-only" | "all-targets";

export type ValueTier = "S" | "A" | "B" | "C";

export interface ValueAssessment {
  /** Actionable reading priority tier: S=must-read, A=skim, B=archive, C=skip */
  tier: ValueTier;
  /** Calibrated 0-100 score (S: 85-100, A: 68-84, B: 45-67, C: 0-44) */
  score?: number;
  /** Concise one-sentence read / skip verdict */
  verdict: string;
  /** Concrete transferable insight / takeaway if worth reading */
  coreTakeaway?: string;
  /** Skeptical critique / limitation / why it may NOT deserve deep time */
  keyLimitation?: string;
  /** Actionable reading plan (e.g. "10分钟速览第3节架构与Table 2消融" / "直接跳过") */
  readingPlan?: string;
  /** Novelty / information gain compared against closest existing items in the user's library */
  noveltyNote: string;
  /** Sub-dimension scores (1-5): novelty/delta, evidence rigor, reusable leverage */
  dimensions?: {
    novelty: number;
    rigor: number;
    reusability: number;
  };
  /** True when only sparse metadata/title was available so tier was conservatively capped */
  evidenceLimited?: boolean;
  /** Existing library item keys referenced for novelty comparison */
  comparedItemKeys: string[];
  /** Specific high-value or low-value signals triggered */
  matchedSignals: string[];
  /** ISO timestamp when this assessment was produced */
  evaluatedAt?: string;
}

export interface ValueRubric {
  /** Whether to co-evaluate item learning value inside the classification LLM call */
  enabled: boolean;
  /** Signals indicating high learning value (must-read / strong skim) */
  highValueSignals: string[];
  /** Signals indicating low value / noise / redundancy (archive / skip) */
  lowValueSignals: string[];
  /** Concrete distribution-calibrated guidelines for each tier */
  tierGuidelines: Record<ValueTier, string>;
  updatedAt?: string;
}

export interface PromptProfile {
  version: 1;
  updatedAt: string;
  systemPromptTemplate: string;
  frameworkDesignLogic: string;
  /** Structured per-collection specs keyed by collectionKey */
  collectionSpecs: Record<string, CollectionSpec>;
  /** Optional legacy field read on migration */
  collectionMetas?: Record<string, CollectionPromptMeta>;
  disambiguationRules: DisambiguationRule[];
  descriptionInjectionMode: DescriptionInjectionMode;
  /** Personal learning-value triage rubric (synced via Zotero Sync Note) */
  valueRubric?: ValueRubric;
  importedFromPath?: string;
}

export interface TaxonomyRuleSet {
  sourceLabel: string;
  frameworkDesignLogic: string;
  /** Positive-only semantic text per key (safe for BM25 Channel A; excludes negative exclusion text) */
  descriptionsByKey: Record<string, string>;
  descriptionsByName: Record<string, string>;
  /** Full structured specs for LLM admission/exclusion evaluation */
  specsByKey?: Record<string, CollectionSpec>;
  disambiguationRules: DisambiguationRule[];
  globalNotes: string[];
}

export interface ExemplarMatch {
  itemKey: string;
  title: string;
  year: string;
  score: number;
}

export interface DuplicateHint {
  itemKey: string;
  title: string;
  reason: "doi" | "arxiv" | "title-similarity";
  similarity: number;
}

export interface CandidateScore {
  collectionKey: string;
  collectionName: string;
  path: string;
  isLeaf: boolean;
  itemCount: number;
  channelAScore: number;
  channelARank: number;
  channelBScore: number;
  channelBRank: number;
  rrfScore: number;
  finalRank: number;
  exemplars: ExemplarMatch[];
  taxonomyDescription?: string;
}

export interface BM25QueryResult {
  candidates: CandidateScore[];
  possibleDuplicate: DuplicateHint | null;
  queryTokenCount: number;
  insufficientContent: boolean;
  elapsedMs: number;
}

export interface SelectedCollection {
  key: string;
  name: string;
  path: string;
  role: "primary" | "secondary";
  reason: string;
  bm25Rank: number | null;
  fromFallbackDirectory: boolean;
}

export interface LLMRecommendation {
  primary: {
    key: string;
    reason: string;
  } | null;
  secondary: Array<{
    key: string;
    reason: string;
  }>;
  confidence: number;
  needsReview: boolean;
  suggestedTags: string[];
  /** Lightweight Stage-2 first-pass value hint (v2) */
  valueHint?: ValueHint;
  /** @deprecated Legacy v1 value assessment retained only for reading old cached records */
  valueAssessment?: ValueAssessment;
  rawText?: string;
  model?: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

export interface RecommendationResult {
  itemID: number;
  itemKey: string;
  itemTitle: string;
  tier: RecommendationTier;
  engine: "hybrid-llm" | "bm25-only";
  selected: SelectedCollection[];
  candidates: CandidateScore[];
  confidence: number;
  gateReasons: string[];
  suggestedTags: string[];
  /** Lightweight Stage-2 first-pass value hint (v2) */
  valueHint?: ValueHint;
  /** @deprecated Legacy v1 value assessment retained only for reading old cached records */
  valueAssessment?: ValueAssessment;
  appliedValueTier?: ValueTier | null;
  possibleDuplicate: DuplicateHint | null;
  insufficientContent: boolean;
  existingLeafKeys: string[];
  existingNonLeafKeys: string[];
  createdAt: string;
  applied: boolean;
  appliedAt?: string;
  errorMessage?: string;
}

export interface UndoRecord {
  id: string;
  itemID: number;
  itemKey: string;
  itemTitle: string;
  addedCollectionKeys: string[];
  removedCollectionKeys: string[];
  addedTags: string[];
  removedTags?: string[];
  timestamp: string;
  source: "auto-filed" | "manual-apply" | "batch-apply" | "value-tag";
  undone?: boolean;
}

export interface PluginConfig {
  mode: OperationMode;
  autoFileThreshold: number;
  autoFileTag: string;
  removeNonLeafOnAutoFile: boolean;
  leafOnly: boolean;
  maxCollections: number;
  topKCandidates: number;
  debounceSeconds: number;
  batchConcurrency: number;
  fulltextMaxChars: number;
  taxonomyFilePath: string;
  taxonomyInlineText: string;
  llmPreset: LLMPresetId;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  llmTemperature: number;
  llmTimeoutMs: number;
  allowFullDirectoryFallback: boolean;
  enableValueAssessment: boolean;
  autoApplyValueTag: boolean;
  valueTagPrefix: string;
  enableCloudNoteSync: boolean;
  externalSyncFilePath: string;
  enabledLibraryIDs: number[];
}

export const DEFAULT_CONFIG: PluginConfig = {
  mode: "hybrid-auto",
  autoFileThreshold: 0.85,
  autoFileTag: "auto-filed",
  removeNonLeafOnAutoFile: true,
  leafOnly: true,
  maxCollections: 3,
  topKCandidates: 12,
  debounceSeconds: 5,
  batchConcurrency: 4,
  fulltextMaxChars: 5000,
  taxonomyFilePath: "",
  taxonomyInlineText: "",
  llmPreset: "deepseek",
  llmBaseUrl: "https://api.deepseek.com/v1",
  llmApiKey: "",
  llmModel: "deepseek-chat",
  llmTemperature: 0.1,
  llmTimeoutMs: 30000,
  allowFullDirectoryFallback: true,
  enableValueAssessment: true,
  autoApplyValueTag: false,
  valueTagPrefix: "val/",
  enableCloudNoteSync: true,
  externalSyncFilePath: "",
  enabledLibraryIDs: [],
};

export const LLM_PRESETS: Record<
  LLMPresetId,
  { label: string; baseUrl: string; defaultModel: string }
> = {
  deepseek: {
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
  },
  openai: {
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1-mini",
  },
  qwen: {
    label: "Qwen (DashScope)",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
  },
  openrouter: {
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "openai/gpt-4.1-mini",
  },
  ollama: {
    label: "Ollama (Local)",
    baseUrl: "http://localhost:11434/v1",
    defaultModel: "qwen2.5:14b",
  },
  custom: {
    label: "Custom OpenAI-Compatible",
    baseUrl: "",
    defaultModel: "",
  },
};

export const STATUS_TAG_FILTER = new Set([
  "/unread",
  "unread",
  "⭐ new",
  "new",
  "📖 in progress",
  "in progress",
  "auto-filed",
  "to read",
  "toread",
  "read",
]);

export interface HttpRequestOptions {
  method: "POST" | "GET";
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface HttpResponse {
  status: number;
  text: string;
}

export type HttpRequester = (options: HttpRequestOptions) => Promise<HttpResponse>;
