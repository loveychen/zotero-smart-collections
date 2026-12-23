import {
  DEFAULT_SYSTEM_PROMPT_TEMPLATE,
  estimateTokens,
  renderSystemPrompt,
} from "./prompt-manager.ts";
import { selectRelevantDisambiguationRules } from "./taxonomy-parser.ts";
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
} from "./types.ts";

export interface PromptPayload {
  system: string;
  user: string;
  injectedRuleCount: number;
  includedFullDirectory: boolean;
  estimatedTokens: number;
}

export function buildLLMPrompt(params: {
  item: ItemDocument;
  candidates: CandidateScore[];
  allTargetCollections: CollectionNode[];
  rules: TaxonomyRuleSet | null;
  promptProfile?: PromptProfile | null;
  config: Pick<PluginConfig, "leafOnly" | "maxCollections" | "allowFullDirectoryFallback">;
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

  const system = renderSystemPrompt({
    template: promptProfile?.systemPromptTemplate || DEFAULT_SYSTEM_PROMPT_TEMPLATE,
    frameworkDesignLogic: frameworkLogic,
    disambiguationBlock: disambigLines.join("\n"),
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

  const user = userLines.join("\n");
  return {
    system,
    user,
    injectedRuleCount: relevantRules.length,
    includedFullDirectory,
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

  return {
    primary,
    secondary,
    confidence: Number(confidence.toFixed(3)),
    needsReview,
    suggestedTags,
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
