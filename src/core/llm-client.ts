import {
  DEFAULT_SYSTEM_PROMPT_TEMPLATE,
  estimateTokens,
  normalizeValueRubric,
  renderSystemPrompt,
  renderValueRubricBlock,
} from "./prompt-manager.ts";
import { selectRelevantDisambiguationRules } from "./taxonomy-parser.ts";
import {
  buildStandaloneValuePromptV2,
  buildTargetPayload,
  finalizeValueAudit,
  parseValueAuditStrict,
  parseValueHintStrict,
  verifyValueHintAgainstEvidence,
  type ValueAudit,
  type ValueEvidence,
  type ValueGradeResult,
  type ValueHint,
  type ValueTarget,
} from "./value-v2.ts";
import type {
  CandidateScore,
  CollectionNode,
  CollectionSpec,
  HttpRequester,
  ItemDocument,
  LLMRecommendation,
  PluginConfig,
  PromptProfile,
  TaxonomyRuleSet,
  ValueAssessment,
  ValueTier,
} from "./types.ts";

export interface PromptPayload {
  system: string;
  user: string;
  injectedRuleCount: number;
  includedFullDirectory: boolean;
  includedValueRubric: boolean;
  closestItemKeys: string[];
  targetEvidence?: ValueEvidence;
  estimatedTokens: number;
}

function buildFallbackEvidenceFromItem(item: ItemDocument): ValueEvidence {
  if (item.evidence && item.evidence.segments.length > 0) {
    return item.evidence;
  }
  const segments: ValueEvidence["segments"] = [];
  const metaLines: string[] = [];
  if (item.title.trim()) metaLines.push(`Title: ${item.title.trim()}`);
  if (item.itemType.trim()) metaLines.push(`Type: ${item.itemType.trim()}`);
  if (item.creators.length > 0) metaLines.push(`Creators: ${item.creators.slice(0, 6).join(", ")}`);
  if (item.publicationTitle.trim()) metaLines.push(`Venue/Source: ${item.publicationTitle.trim()}`);
  if (item.date.trim()) metaLines.push(`Date: ${item.date.trim()}`);
  if (metaLines.length > 0) {
    segments.push({ id: "meta_01", kind: "meta", locator: "Metadata", text: metaLines.join("\n") });
  }
  const abs = item.abstractNote.trim();
  if (abs.length >= 25) {
    segments.push({ id: "abs_01", kind: "abstract", locator: "Abstract", text: abs.slice(0, 2200) });
  }
  const body = item.fulltextExcerpt.trim();
  if (body.length >= 120) {
    segments.push({ id: "body_01", kind: "body", locator: "Body Excerpt", text: body.slice(0, 3200) });
  }
  const coverage: ValueEvidence["coverage"] =
    body.length >= 900
      ? "sufficient"
      : body.length >= 180
      ? "partial"
      : abs.length >= 50
      ? "abstract"
      : item.title.trim()
      ? "metadata"
      : "none";
  return { coverage, issues: [], segments };
}

export function buildLLMPrompt(params: {
  item: ItemDocument;
  candidates: CandidateScore[];
  allTargetCollections: CollectionNode[];
  rules: TaxonomyRuleSet | null;
  promptProfile?: PromptProfile | null;
  config: Pick<
    PluginConfig,
    "leafOnly" | "maxCollections" | "allowFullDirectoryFallback"
  > &
    Partial<Pick<PluginConfig, "enableValueAssessment">>;
}): PromptPayload {
  const { item, candidates, allTargetCollections, rules, promptProfile, config } = params;

  const effectiveRules: TaxonomyRuleSet | null = rules;
  const relevantRules = selectRelevantDisambiguationRules(
    effectiveRules,
    candidates.map((c) => c.collectionKey),
    candidates.map((c) => c.collectionName),
    4,
  );

  const disambigLines: string[] = [];
  for (const r of relevantRules) {
    disambigLines.push(`### ${r.title}`);
    if (r.askFirst) disambigLines.push(`Ask first: ${r.askFirst}`);
    if (r.criteria) disambigLines.push(`Criteria:\n${r.criteria}`);
  }

  const frameworkLogic =
    promptProfile?.frameworkDesignLogic?.trim() ||
    effectiveRules?.frameworkDesignLogic?.trim() ||
    (effectiveRules?.globalNotes?.length
      ? effectiveRules.globalNotes.map((n) => `- ${n}`).join("\n")
      : "");

  const rubric = normalizeValueRubric(promptProfile?.valueRubric);
  const includedValueRubric =
    (config.enableValueAssessment ?? true) && rubric.enabled;
  const valueRubricBlock = includedValueRubric ? renderValueRubricBlock(rubric) : "";

  const system = renderSystemPrompt({
    template: promptProfile?.systemPromptTemplate || DEFAULT_SYSTEM_PROMPT_TEMPLATE,
    frameworkDesignLogic: frameworkLogic,
    disambiguationBlock: disambigLines.join("\n"),
    valueRubricBlock,
    includeValueAssessment: includedValueRubric,
    leafOnly: config.leafOnly,
    maxCollections: config.maxCollections,
  });

  const userLines: string[] = [
    "## Target Document",
    `Title: ${item.title || "(untitled)"}`,
    `Type: ${item.itemType}`,
  ];
  if (item.creators.length > 0) {
    userLines.push(`Creators: ${item.creators.slice(0, 5).join(", ")}`);
  }
  if (item.publicationTitle) {
    userLines.push(`Venue/Source: ${item.publicationTitle}`);
  }
  if (item.tags.length > 0) {
    userLines.push(`Existing Tags: ${item.tags.slice(0, 12).join(", ")}`);
  }
  if (item.abstractNote) {
    userLines.push(`Abstract:\n${item.abstractNote.slice(0, 1800)}`);
  }
  if (item.notesExcerpt) {
    userLines.push(`Notes:\n${item.notesExcerpt.slice(0, 600)}`);
  }
  if (item.fulltextExcerpt) {
    userLines.push(`Fulltext Excerpt:\n${item.fulltextExcerpt.slice(0, 3200)}`);
  }

  const formatSpecDetails = (colKey: string, fallbackDesc?: string): string => {
    const spec: CollectionSpec | undefined =
      promptProfile?.collectionSpecs?.[colKey] ?? effectiveRules?.specsByKey?.[colKey];
    const lines: string[] = [];
    const summary = spec?.summary?.trim() || fallbackDesc?.trim();
    if (summary) lines.push(`   Summary: ${summary}`);
    if (spec && spec.admissionCriteria.length > 0) {
      lines.push(`   Admit if: ${spec.admissionCriteria.join(" | ")}`);
    }
    if (spec && spec.exclusionCriteria.length > 0) {
      lines.push(`   Exclude if: ${spec.exclusionCriteria.join(" | ")}`);
    }
    if (spec && spec.keywords.length > 0) {
      lines.push(`   Keywords: ${spec.keywords.join(", ")}`);
    }
    if (spec && spec.anchorItems.length > 0) {
      const anchors = spec.anchorItems
        .slice(0, 2)
        .map((a) => `"${a.title.slice(0, 80)}"${a.year ? ` (${a.year})` : ""}`)
        .join("; ");
      lines.push(`   Anchor papers: ${anchors}`);
    }
    return lines.join("\n");
  };

  userLines.push("", "## Top BM25 Candidate Collections (Ranked by Dual-Channel BM25)");
  for (const c of candidates) {
    userLines.push(
      `${c.finalRank}. [${c.collectionKey}] ${c.path} (items=${c.itemCount}, bm25_profile=#${c.channelARank}, bm25_knn=#${c.channelBRank})`,
    );
    const specBlock = formatSpecDetails(c.collectionKey, c.taxonomyDescription);
    if (specBlock) userLines.push(specBlock);
    if (c.exemplars.length > 0) {
      const exStr = c.exemplars
        .map((e) => `"${e.title.slice(0, 90)}"${e.year ? ` (${e.year})` : ""}`)
        .join("; ");
      userLines.push(`   Similar items already in this collection: ${exStr}`);
    }
  }

  const injectAllDescriptions = promptProfile?.descriptionInjectionMode === "all-targets";
  const candSet = new Set(candidates.map((c) => c.collectionKey));
  const others = allTargetCollections.filter((c) => !candSet.has(c.key));

  const includedFullDirectory =
    others.length > 0 &&
    (injectAllDescriptions ||
      (config.allowFullDirectoryFallback && allTargetCollections.length <= 65));

  if (includedFullDirectory) {
    userLines.push(
      "",
      injectAllDescriptions
        ? "## All Other Valid Collections (Full Collection Specs)"
        : "## Other Valid Collections (use ONLY if none of the Top BM25 candidates above fit; set needs_review=true if chosen)",
    );
    if (injectAllDescriptions) {
      for (const c of others) {
        userLines.push(`- [${c.key}] ${c.path}`);
        const specBlock = formatSpecDetails(
          c.key,
          effectiveRules?.descriptionsByKey[c.key] ??
            effectiveRules?.descriptionsByName[c.name.toLowerCase()],
        );
        if (specBlock) userLines.push(specBlock);
      }
    } else {
      userLines.push(others.map((c) => `[${c.key}] ${c.name}`).join(" | "));
    }
  }

  // Deduplicated Top-6 closest existing items across BM25 candidates for novelty / duplicate evaluation
  const closestMap = new Map<
    string,
    { itemKey: string; title: string; year: string; score: number; collectionName: string }
  >();
  for (const c of candidates) {
    for (const ex of c.exemplars) {
      if (!ex.itemKey || ex.itemKey === item.key) continue;
      const prev = closestMap.get(ex.itemKey);
      if (!prev || ex.score > prev.score) {
        closestMap.set(ex.itemKey, {
          itemKey: ex.itemKey,
          title: ex.title,
          year: ex.year,
          score: ex.score,
          collectionName: c.collectionName,
        });
      }
    }
  }
  const closestItems = Array.from(closestMap.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);

  // For Stage-2 joint value_hint screening: provide ONLY clean target.segments (strictly isolated from filing neighbors)
  let targetEvidence: ValueEvidence | undefined;
  if (includedValueRubric) {
    targetEvidence = buildFallbackEvidenceFromItem(item);
    userLines.push(
      "",
      "## Value Hint Target Segments (STRICT ISOLATION: use ONLY target.segments below for value_hint; NEVER use candidates or exemplars above)",
      JSON.stringify({
        target: buildTargetPayload({
          title: item.title || "(untitled)",
          itemType: item.itemType,
          evidence: targetEvidence,
        }),
      }),
    );
  }

  const user = userLines.join("\n");
  return {
    system,
    user,
    injectedRuleCount: relevantRules.length,
    includedFullDirectory,
    includedValueRubric,
    closestItemKeys: closestItems.map((x) => x.itemKey),
    targetEvidence,
    estimatedTokens: estimateTokens(system) + estimateTokens(user),
  };
}

/**
 * Extract JSON object from raw LLM content, tolerating markdown code fences and preamble.
 */
export function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  // Strip ```json ... ``` fences if present
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed;

  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Try extracting outermost {...}
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const sliced = candidate.slice(firstBrace, lastBrace + 1);
      const parsed = JSON.parse(sliced);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    }
  }

  throw new Error("LLM response did not contain a valid JSON object");
}

/**
 * Validate and sanitize raw LLM JSON strictly against the library's legal collection whitelist.
 */
export function sanitizeLLMRecommendation(
  parsed: Record<string, unknown>,
  validKeys: Set<string>,
  maxCollections: number,
  rawText?: string,
  targetEvidence?: ValueEvidence,
): LLMRecommendation {
  const seen = new Set<string>();
  let rejectedAny = false;

  const parseEntry = (raw: unknown): { key: string; reason: string } | null => {
    if (!raw) return null;
    if (typeof raw === "string") {
      const key = raw.trim();
      if (validKeys.has(key) && !seen.has(key)) {
        seen.add(key);
        return { key, reason: "" };
      }
      if (key) rejectedAny = true;
      return null;
    }
    if (typeof raw === "object" && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      const key = typeof obj.key === "string" ? obj.key.trim() : "";
      const reason = typeof obj.reason === "string" ? obj.reason.trim() : "";
      if (key && validKeys.has(key) && !seen.has(key)) {
        seen.add(key);
        return { key, reason };
      }
      if (key) rejectedAny = true;
    }
    return null;
  };

  let primary = parseEntry(parsed.primary);
  const secondary: Array<{ key: string; reason: string }> = [];

  if (Array.isArray(parsed.secondary)) {
    for (const item of parsed.secondary) {
      if (secondary.length >= Math.max(0, maxCollections - 1)) break;
      const entry = parseEntry(item);
      if (entry) {
        if (!primary) {
          primary = entry;
        } else {
          secondary.push(entry);
        }
      }
    }
  }

  let confidence =
    typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
      ? Math.max(0, Math.min(1, parsed.confidence))
      : 0.5;

  let needsReview = Boolean(parsed.needs_review ?? parsed.needsReview ?? false);

  // Penalize confidence and force review if LLM hallucinated any invalid/non-leaf key
  if (rejectedAny) {
    confidence = Math.min(confidence, 0.72);
    needsReview = true;
  }
  if (!primary) {
    confidence = 0;
    needsReview = true;
  }

  const suggestedTags: string[] = [];
  const rawTags = parsed.suggested_tags ?? parsed.suggestedTags;
  if (Array.isArray(rawTags)) {
    for (const t of rawTags) {
      if (typeof t === "string" && t.trim() && suggestedTags.length < 5) {
        suggestedTags.push(t.trim());
      }
    }
  }

  // Parse Stage-2 v2 lightweight value_hint safely (errors isolated so valid filing is never discarded)
  let valueHint: ValueHint | undefined;
  const rawHint = parsed.value_hint ?? parsed.valueHint;
  if (rawHint) {
    try {
      const h = parseValueHintStrict(rawHint);
      if (targetEvidence) {
        verifyValueHintAgainstEvidence(h, targetEvidence);
      }
      valueHint = h;
    } catch {
      // Isolate malformed value_hint without invalidating collection assignment
      valueHint = undefined;
    }
  }

  const valueAssessment = parseValueAssessmentObject(
    parsed.value_assessment ?? parsed.valueAssessment,
  );

  return {
    primary,
    secondary,
    confidence: Number(confidence.toFixed(3)),
    needsReview,
    suggestedTags,
    valueHint,
    valueAssessment,
    rawText,
  };
}

function normalizeEndpoint(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (clean.endsWith("/chat/completions")) return clean;
  return `${clean}/chat/completions`;
}

export async function requestLLMRecommendation(params: {
  requester: HttpRequester;
  config: PluginConfig;
  prompt: PromptPayload;
  validKeys: Set<string>;
}): Promise<LLMRecommendation> {
  const { requester, config, prompt, validKeys } = params;
  if (!config.llmBaseUrl.trim() || !config.llmModel.trim()) {
    throw new Error("LLM Base URL or Model is not configured");
  }

  const url = normalizeEndpoint(config.llmBaseUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.llmApiKey.trim()) {
    headers["Authorization"] = `Bearer ${config.llmApiKey.trim()}`;
  }

  const buildBody = (useJsonFormat: boolean): string =>
    JSON.stringify({
      model: config.llmModel.trim(),
      temperature: config.llmTemperature,
      ...(useJsonFormat ? { response_format: { type: "json_object" } } : {}),
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
    });

  let lastError: Error | null = null;
  let useJsonFormat = true;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await requester({
        method: "POST",
        url,
        headers,
        body: buildBody(useJsonFormat),
        timeoutMs: config.llmTimeoutMs,
      });

      // Fallback gracefully if provider rejects response_format
      if (res.status === 400 && useJsonFormat && /response_format|json_object/i.test(res.text)) {
        useJsonFormat = false;
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        const delayMs = 800 * Math.pow(2, attempt);
        lastError = new Error(`LLM HTTP ${res.status}: ${res.text.slice(0, 200)}`);
        if (attempt < 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw lastError;
      }

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`LLM HTTP ${res.status}: ${res.text.slice(0, 300)}`);
      }

      const envelope = JSON.parse(res.text) as {
        choices?: Array<{ message?: { content?: string } }>;
        model?: string;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };

      const content = envelope.choices?.[0]?.message?.content;
      if (!content || typeof content !== "string") {
        throw new Error("Empty LLM completion content");
      }

      const parsedJson = extractJsonObject(content);
      const rec = sanitizeLLMRecommendation(
        parsedJson,
        validKeys,
        config.maxCollections,
        content,
        prompt.targetEvidence,
      );
      rec.model = envelope.model ?? config.llmModel;
      if (envelope.usage) {
        rec.usage = {
          promptTokens: envelope.usage.prompt_tokens,
          completionTokens: envelope.usage.completion_tokens,
          totalTokens: envelope.usage.total_tokens,
        };
      }
      return rec;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < 2 && /timeout|network|429|5\d\d/i.test(lastError.message)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error("LLM request failed");
}

export function parseValueAssessmentObject(
  rawVal: unknown,
  allowedComparedKeys?: Set<string>,
): ValueAssessment | undefined {
  if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) {
    return undefined;
  }
  const vObj = rawVal as Record<string, unknown>;
  const rawTier = String(vObj.tier ?? "").trim().toUpperCase();
  if (!/^[SABC]$/.test(rawTier)) return undefined;

  let tier = rawTier as ValueTier;
  const evidenceLimited = Boolean(vObj.evidence_limited ?? vObj.evidenceLimited ?? false);

  // Enforce hard anti-inflation cap if LLM itself marked evidence_limited=true
  if (evidenceLimited && tier === "S") {
    tier = "A";
  }

  let score: number | undefined;
  const rawScore = Number(vObj.score);
  if (Number.isFinite(rawScore)) {
    score = Math.round(Math.max(0, Math.min(100, rawScore)));
    if (evidenceLimited && score > 82) score = 82;
    // Enforce tier-score alignment strictly
    const tierRanges: Record<ValueTier, [number, number]> = {
      S: [85, 100],
      A: [68, 84],
      B: [45, 67],
      C: [0, 44],
    };
    const [minS, maxS] = tierRanges[tier];
    score = Math.max(minS, Math.min(maxS, score));
  }

  const verdict = String(vObj.verdict ?? vObj.summary ?? "").trim().slice(0, 160);
  const coreTakeaway = String(
    vObj.core_takeaway ?? vObj.coreTakeaway ?? vObj.takeaway ?? "",
  )
    .trim()
    .slice(0, 220);
  const keyLimitation = String(
    vObj.key_limitation ?? vObj.keyLimitation ?? vObj.limitation ?? "",
  )
    .trim()
    .slice(0, 220);
  const readingPlan = String(
    vObj.reading_plan ?? vObj.readingPlan ?? "",
  )
    .trim()
    .slice(0, 160);
  const noveltyNote = String(
    vObj.novelty_note ?? vObj.noveltyNote ?? vObj.novelty ?? "",
  )
    .trim()
    .slice(0, 240);

  let dimensions: ValueAssessment["dimensions"];
  const rawDim = vObj.dimensions;
  if (rawDim && typeof rawDim === "object" && !Array.isArray(rawDim)) {
    const dObj = rawDim as Record<string, unknown>;
    const clampDim = (v: unknown): number | null => {
      const n = Number(v);
      if (!Number.isFinite(n)) return null;
      return Math.round(Math.max(1, Math.min(5, n)));
    };
    const novelty = clampDim(dObj.novelty);
    const rigor = clampDim(dObj.rigor);
    const reusability = clampDim(dObj.reusability);
    if (novelty !== null && rigor !== null && reusability !== null) {
      dimensions = { novelty, rigor, reusability };
    }
  }

  const rawCompared = vObj.compared_keys ?? vObj.comparedItemKeys ?? vObj.comparedKeys;
  const comparedItemKeys: string[] = [];
  if (Array.isArray(rawCompared)) {
    for (const k of rawCompared) {
      const clean = String(k ?? "").trim();
      if (!clean || comparedItemKeys.includes(clean)) continue;
      if (allowedComparedKeys !== undefined && !allowedComparedKeys.has(clean)) {
        continue;
      }
      comparedItemKeys.push(clean);
      if (comparedItemKeys.length >= 5) break;
    }
  }

  const rawSignals = vObj.matched_signals ?? vObj.matchedSignals ?? vObj.signals;
  const matchedSignals: string[] = [];
  if (Array.isArray(rawSignals)) {
    for (const s of rawSignals) {
      const clean = String(s ?? "").trim();
      if (clean && matchedSignals.length < 4) {
        matchedSignals.push(clean.slice(0, 90));
      }
    }
  }

  return {
    tier,
    ...(score !== undefined ? { score } : {}),
    verdict: verdict || `判定为 ${tier} 级学习价值`,
    ...(coreTakeaway ? { coreTakeaway } : {}),
    ...(keyLimitation ? { keyLimitation } : {}),
    ...(readingPlan ? { readingPlan } : {}),
    noveltyNote,
    ...(dimensions ? { dimensions } : {}),
    ...(evidenceLimited ? { evidenceLimited: true } : {}),
    comparedItemKeys,
    matchedSignals,
    evaluatedAt: new Date().toISOString(),
  };
}

export async function requestStandaloneValueAssessment(params: {
  requester: HttpRequester;
  config: PluginConfig;
  system: string;
  user: string;
  allowedComparedKeys?: Set<string>;
}): Promise<ValueAssessment> {
  const { requester, config, system, user, allowedComparedKeys } = params;
  if (!config.llmBaseUrl.trim() || !config.llmModel.trim()) {
    throw new Error("请先在设置页配置 LLM Base URL 和 Model");
  }
  if (config.llmPreset !== "ollama" && !config.llmApiKey.trim()) {
    throw new Error("请先在设置页填写 LLM API Key（或切换为本地 Ollama）");
  }

  const url = normalizeEndpoint(config.llmBaseUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.llmApiKey.trim()) {
    headers["Authorization"] = `Bearer ${config.llmApiKey.trim()}`;
  }

  const buildBody = (useJsonFormat: boolean): string =>
    JSON.stringify({
      model: config.llmModel.trim(),
      temperature: config.llmTemperature,
      ...(useJsonFormat ? { response_format: { type: "json_object" } } : {}),
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    });

  let lastError: Error | null = null;
  let useJsonFormat = true;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await requester({
        method: "POST",
        url,
        headers,
        body: buildBody(useJsonFormat),
        timeoutMs: config.llmTimeoutMs,
      });

      if (res.status === 400 && useJsonFormat && /response_format|json_object/i.test(res.text)) {
        useJsonFormat = false;
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        const delayMs = 800 * Math.pow(2, attempt);
        lastError = new Error(`LLM HTTP ${res.status}: ${res.text.slice(0, 200)}`);
        if (attempt < 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw lastError;
      }

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`LLM HTTP ${res.status}: ${res.text.slice(0, 300)}`);
      }

      const envelope = JSON.parse(res.text) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = envelope.choices?.[0]?.message?.content;
      if (!content || typeof content !== "string") {
        throw new Error("Empty LLM value assessment content");
      }

      const parsedJson = extractJsonObject(content);
      const rawAssessment =
        parsedJson.value_assessment ?? parsedJson.valueAssessment ?? parsedJson;
      const assessment = parseValueAssessmentObject(rawAssessment, allowedComparedKeys);
      if (!assessment) {
        throw new Error("LLM response did not include a valid S/A/B/C value tier");
      }
      return assessment;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < 2 && /timeout|network|429|5\d\d/i.test(lastError.message)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error("Value assessment request failed");
}

/**
 * Learning Value System v2: Strictly isolated Standalone Deep Value Audit.
 * - Sends ONLY target.segments (zero library neighbors, zero old tags, zero user notes).
 * - Model outputs source, lesson, question, 5 atomic marks (with verbatim quotes), and body limitation.
 * - Local deterministic verifier checks every quote against target.segments and computes final score/tier.
 * - Allows at most 1 schema/citation repair pass if the first JSON has minor formatting/citation errors.
 */
export async function requestStandaloneValueAuditV2(params: {
  requester: HttpRequester;
  config: PluginConfig;
  target: ValueTarget;
  customGuidance?: { highSignals?: string[]; lowSignals?: string[] };
}): Promise<{ audit: ValueAudit | null; result: ValueGradeResult; model: string }> {
  const { requester, config, target, customGuidance } = params;

  // Short-circuit zero-token pending state when literally no readable text exists
  if (target.evidence.coverage === "none") {
    return {
      audit: null,
      result: { state: "pending", tier: null, score: null, reason: "none" },
      model: config.llmModel.trim() || "local",
    };
  }

  if (!config.llmBaseUrl.trim() || !config.llmModel.trim()) {
    throw new Error("请先在设置页配置 LLM Base URL 和 Model");
  }
  if (config.llmPreset !== "ollama" && !config.llmApiKey.trim()) {
    throw new Error("请先在设置页填写 LLM API Key（或切换为本地 Ollama）");
  }

  const prompt = buildStandaloneValuePromptV2(target, customGuidance);
  const url = normalizeEndpoint(config.llmBaseUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.llmApiKey.trim()) {
    headers["Authorization"] = `Bearer ${config.llmApiKey.trim()}`;
  }

  let useJsonFormat = true;
  let lastError: Error | null = null;
  let schemaAttempts = 0;
  const maxSchemaRepairs = 2;
  const messages: Array<{ role: string; content: string }> = [
    { role: "system", content: prompt.system },
    { role: "user", content: prompt.user },
  ];

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await requester({
        method: "POST",
        url,
        headers,
        body: JSON.stringify({
          model: config.llmModel.trim(),
          temperature: schemaAttempts > 0 ? 0 : config.llmTemperature,
          ...(useJsonFormat ? { response_format: { type: "json_object" } } : {}),
          messages,
        }),
        timeoutMs: config.llmTimeoutMs,
      });

      if (res.status === 400 && useJsonFormat && /response_format|json_object/i.test(res.text)) {
        useJsonFormat = false;
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        const delayMs = 800 * Math.pow(2, attempt);
        lastError = new Error(`LLM HTTP ${res.status}: ${res.text.slice(0, 200)}`);
        if (attempt < 4) {
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw lastError;
      }

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`LLM HTTP ${res.status}: ${res.text.slice(0, 300)}`);
      }

      const envelope = JSON.parse(res.text) as {
        choices?: Array<{ message?: { content?: string } }>;
        model?: string;
      };
      const content = envelope.choices?.[0]?.message?.content;
      if (!content || typeof content !== "string") {
        throw new Error("LLM 返回空内容");
      }

      try {
        const parsedJson = extractJsonObject(content);
        const audit = parseValueAuditStrict(parsedJson);
        const result = finalizeValueAudit(audit, target.evidence, {
          requireTwoQuotesForHighMarks: true,
        });
        return {
          audit,
          result,
          model: envelope.model ?? config.llmModel.trim(),
        };
      } catch (valErr) {
        const msg = valErr instanceof Error ? valErr.message : String(valErr);
        lastError = new Error(`价值审计校验未通过：${msg}`);
        if (schemaAttempts < maxSchemaRepairs) {
          schemaAttempts++;
          messages.push({ role: "assistant", content });
          messages.push({
            role: "user",
            content: `你上一条 JSON 未通过严格校验（原因：${msg}）。请仅修正未通过的字段并重新返回完整合法 JSON：每个 refs[].quote 必须直接从 target.segments[].text 原样逐字复制（不要改写、省略或自造引文，也不要加额外解释文字），4/5分项至少含 2 条不同短引，禁止输出 tier/score/reading_plan，覆盖度非 sufficient/partial 时 marks 与 limitation 全为 null。`,
          });
          continue;
        }
        // Final graceful check: if the ONLY issue on repair pass was single quote on a 4/5 mark,
        // accept verbatim-verified audit rather than failing the user while still rejecting fabricated quotes
        try {
          const parsedJson = extractJsonObject(content);
          const audit = parseValueAuditStrict(parsedJson);
          const result = finalizeValueAudit(audit, target.evidence, {
            requireTwoQuotesForHighMarks: false,
          });
          return {
            audit,
            result,
            model: envelope.model ?? config.llmModel.trim(),
          };
        } catch {
          throw lastError;
        }
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < 4 && /timeout|network|429|5\d\d/i.test(lastError.message)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error("深度价值审计请求失败");
}

export async function requestLLMTextCompletion(params: {
  requester: HttpRequester;
  config: PluginConfig;
  system: string;
  user: string;
  expectJson?: boolean;
}): Promise<string> {
  const { requester, config, system, user, expectJson = false } = params;
  if (!config.llmBaseUrl.trim() || !config.llmModel.trim()) {
    throw new Error("请先在设置页配置 LLM Base URL 和 Model");
  }
  if (config.llmPreset !== "ollama" && !config.llmApiKey.trim()) {
    throw new Error("请先在设置页填写 LLM API Key（或切换为本地 Ollama）");
  }

  const url = normalizeEndpoint(config.llmBaseUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.llmApiKey.trim()) {
    headers["Authorization"] = `Bearer ${config.llmApiKey.trim()}`;
  }

  const send = async (useJsonFormat: boolean) =>
    requester({
      method: "POST",
      url,
      headers,
      body: JSON.stringify({
        model: config.llmModel.trim(),
        temperature: Math.min(0.4, Math.max(0.1, config.llmTemperature)),
        ...(useJsonFormat ? { response_format: { type: "json_object" } } : {}),
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      timeoutMs: config.llmTimeoutMs,
    });

  let res = await send(expectJson);
  if (res.status === 400 && expectJson && /response_format|json_object/i.test(res.text)) {
    res = await send(false);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`LLM HTTP ${res.status}: ${res.text.slice(0, 220)}`);
  }

  const envelope = JSON.parse(res.text) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = envelope.choices?.[0]?.message?.content;
  if (!content || typeof content !== "string") {
    throw new Error("LLM 返回空内容");
  }
  return content.trim();
}

export async function testLLMConnection(
  requester: HttpRequester,
  config: PluginConfig,
): Promise<{ ok: boolean; latencyMs: number; message: string }> {
  const start = Date.now();
  if (!config.llmBaseUrl.trim() || !config.llmModel.trim()) {
    return { ok: false, latencyMs: 0, message: "Base URL or Model is empty" };
  }
  const url = normalizeEndpoint(config.llmBaseUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.llmApiKey.trim()) {
    headers["Authorization"] = `Bearer ${config.llmApiKey.trim()}`;
  }

  try {
    const res = await requester({
      method: "POST",
      url,
      headers,
      body: JSON.stringify({
        model: config.llmModel.trim(),
        max_tokens: 16,
        temperature: 0,
        messages: [{ role: "user", content: "Reply with OK" }],
      }),
      timeoutMs: Math.min(config.llmTimeoutMs, 15000),
    });
    const latencyMs = Date.now() - start;
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, latencyMs, message: `Connected (${latencyMs}ms)` };
    }
    return {
      ok: false,
      latencyMs,
      message: `HTTP ${res.status}: ${res.text.slice(0, 160)}`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
