/**
 * Long-Document Segmented Evaluation (Map) + Bounded Read-Only Agent Loop + v2 Synthesis (Reduce)
 *
 * Designed specifically for long technical reports & papers (>14,000 chars, e.g. 127KB RSIAgent / 254KB MiniMax-M4)
 * where a single static 8KB slice inevitably misses core architecture, ablations, failure modes, or appendices.
 *
 * Architecture:
 * 1. Partition full sanitized sections into 3–5 balanced semantic chunks spanning the whole document.
 * 2. MAP (parallel, bounded concurrency): independently audit each chunk for mechanisms, empirical rigor,
 *    limitations, and transferable insights—each citing verbatim quotes from registered `body_xx` segments.
 * 3. BOUNDED AGENT LOOP (<= 3 steps, strictly read-only local tools, zero external network):
 *    - `read_section(section_index, offset?)`: deep-read any section from the full outline
 *    - `search_document(query)`: keyword search across the full 250KB text (e.g. "ablation", "latency", "failure")
 *    - `submit_audit(audit)`: submit final v2 5-axis atomic ValueAudit
 * 4. REDUCE & VERIFY: every quote in the final ValueAudit is verbatim-verified against the accumulated
 *    `evidencePool`, and score/tier are deterministically computed by `finalizeValueAudit` + `gradeIntrinsicValue`.
 *    Strict input isolation is preserved throughout (ZERO library neighbors, old tags, or user notes).
 */

import { extractJsonObject } from "./llm-client.ts";
import type { HttpRequester, PluginConfig } from "./types.ts";
import {
  buildStandaloneValuePromptV2,
  finalizeValueAudit,
  parseValueAuditStrict,
  valueAuditSchema,
  type ValueAudit,
  type ValueEvidence,
  type ValueEvidenceSegment,
  type ValueGradeResult,
  type ValueTarget,
} from "./value-v2.ts";

export interface IndexedSection {
  index: number;
  locator: string;
  text: string;
}

export interface LongDocAuditParams {
  requester: HttpRequester;
  config: PluginConfig;
  title: string;
  itemType: string;
  baseEvidence: ValueEvidence;
  fullSections: IndexedSection[];
  customGuidance?: { highSignals?: string[]; lowSignals?: string[] };
  maxChunks?: number;
  maxAgentSteps?: number;
  onProgress?: (stageMessage: string) => void;
}

export interface LongDocAuditResult {
  audit: ValueAudit | null;
  result: ValueGradeResult;
  model: string;
  assembledEvidence: ValueEvidence;
  trace: string[];
}

interface SemanticChunk {
  chunkIndex: number;
  label: string;
  sectionRange: string;
  segments: ValueEvidenceSegment[];
}

interface ChunkNote {
  chunkIndex: number;
  label: string;
  summary: string;
  mechanisms: string[];
  evidenceFindings: string[];
  limitations: string[];
  reusableInsights: string[];
  segmentIds: string[];
}

const LONG_DOC_THRESHOLD_CHARS = 14000;

export function shouldUseLongDocPipeline(fullSections?: IndexedSection[]): boolean {
  if (!fullSections || fullSections.length < 3) return false;
  const totalChars = fullSections.reduce((s, sec) => s + sec.text.length, 0);
  return totalChars > LONG_DOC_THRESHOLD_CHARS;
}

function normalizeEndpoint(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (clean.endsWith("/chat/completions")) return clean;
  return `${clean}/chat/completions`;
}

async function callJsonCompletion(params: {
  requester: HttpRequester;
  config: PluginConfig;
  messages: Array<{ role: string; content: string }>;
  temperature?: number;
}): Promise<{ content: string; model: string }> {
  const { requester, config, messages } = params;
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

  let useJsonFormat = true;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await requester({
        method: "POST",
        url,
        headers,
        body: JSON.stringify({
          model: config.llmModel.trim(),
          temperature: params.temperature ?? config.llmTemperature,
          ...(useJsonFormat ? { response_format: { type: "json_object" } } : {}),
          messages,
        }),
        timeoutMs: Math.max(config.llmTimeoutMs, 45000),
      });

      if (res.status === 400 && useJsonFormat && /response_format|json_object/i.test(res.text)) {
        useJsonFormat = false;
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`LLM HTTP ${res.status}: ${res.text.slice(0, 200)}`);
        if (attempt < 2) {
          await new Promise<void>((r) => setTimeout(r, 800 * Math.pow(2, attempt)));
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
      return { content, model: envelope.model ?? config.llmModel.trim() };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < 2 && /timeout|network|429|5\d\d/i.test(lastError.message)) {
        await new Promise<void>((r) => setTimeout(r, 700 * (attempt + 1)));
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error("长文分段评估请求失败");
}

/**
 * Partition full sections into 3..maxChunks balanced semantic chunks spanning the entire document.
 * Each chunk receives representative verbatim excerpts from its covered sections (capped per chunk
 * so parallel Map calls stay fast and within context limits).
 */
export function buildSemanticChunks(
  fullSections: IndexedSection[],
  maxChunks = 4,
  perChunkCharBudget = 6800,
): { chunks: SemanticChunk[]; bodySegments: ValueEvidenceSegment[] } {
  const totalChars = fullSections.reduce((s, x) => s + x.text.length, 0);
  const desiredChunks = Math.max(
    2,
    Math.min(maxChunks, Math.ceil(totalChars / 32000) + 1),
  );

  // Group contiguous sections by cumulative character proportion
  const targetPerGroup = totalChars / desiredChunks;
  const groups: IndexedSection[][] = [];
  let curGroup: IndexedSection[] = [];
  let curLen = 0;

  for (let i = 0; i < fullSections.length; i++) {
    const sec = fullSections[i]!;
    curGroup.push(sec);
    curLen += sec.text.length;
    const remainingGroups = desiredChunks - groups.length - 1;
    const remainingSections = fullSections.length - i - 1;
    if (remainingGroups > 0 && curLen >= targetPerGroup && remainingSections >= remainingGroups) {
      groups.push(curGroup);
      curGroup = [];
      curLen = 0;
    }
  }
  if (curGroup.length > 0) groups.push(curGroup);

  const chunks: SemanticChunk[] = [];
  const bodySegments: ValueEvidenceSegment[] = [];
  let nextSegIdx = 1;

  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const secs = groups[gIdx]!;
    const segs: ValueEvidenceSegment[] = [];
    const groupChars = secs.reduce((s, x) => s + x.text.length, 0);

    let used = 0;
    for (const sec of secs) {
      if (used >= perChunkCharBudget - 250) break;
      const proportionalShare = Math.round(
        (sec.text.length / Math.max(1, groupChars)) * perChunkCharBudget,
      );
      const alloc = Math.max(
        450,
        Math.min(perChunkCharBudget - used, Math.max(proportionalShare, 900), 2400),
      );
      const slice = sec.text.slice(0, alloc).trim();
      if (slice.length < 40) continue;

      const seg: ValueEvidenceSegment = {
        id: `body_${String(nextSegIdx++).padStart(2, "0")}`,
        kind: "body",
        locator: sec.locator,
        text: slice,
      };
      segs.push(seg);
      bodySegments.push(seg);
      used += slice.length;
    }

    const firstLoc = secs[0]?.locator ?? `分区 ${gIdx + 1}`;
    const lastLoc = secs[secs.length - 1]?.locator ?? firstLoc;
    const sectionRange =
      secs.length === 1
        ? `[S${secs[0]!.index}] ${firstLoc}`
        : `[S${secs[0]!.index}..S${secs[secs.length - 1]!.index}] ${firstLoc} → ${lastLoc}`;

    chunks.push({
      chunkIndex: gIdx + 1,
      label: `分区 ${gIdx + 1}/${groups.length}`,
      sectionRange,
      segments: segs,
    });
  }

  return { chunks, bodySegments };
}

/**
 * Search across the full sanitized sections for a keyword/phrase and return top matching windows.
 */
export function searchFullSections(
  fullSections: IndexedSection[],
  query: string,
  maxHits = 3,
  windowChars = 1200,
): Array<{ sectionIndex: number; locator: string; snippet: string }> {
  const cleanQ = query.trim();
  if (!cleanQ) return [];
  const terms = cleanQ
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (terms.length === 0) return [];

  const scoredHits: Array<{
    sectionIndex: number;
    locator: string;
    snippet: string;
    score: number;
  }> = [];

  for (const sec of fullSections) {
    const lower = sec.text.toLowerCase();
    const locLower = sec.locator.toLowerCase();
    let score = 0;
    let firstPos = -1;

    // Exact phrase boost
    const exactIdx = lower.indexOf(cleanQ.toLowerCase());
    if (exactIdx !== -1) {
      score += 10;
      firstPos = exactIdx;
    }
    if (locLower.includes(cleanQ.toLowerCase())) {
      score += 6;
    }

    for (const term of terms) {
      let idx = lower.indexOf(term);
      let count = 0;
      while (idx !== -1 && count < 6) {
        if (firstPos === -1) firstPos = idx;
        count++;
        idx = lower.indexOf(term, idx + term.length);
      }
      score += count * 1.5;
      if (locLower.includes(term)) score += 3;
    }

    if (score <= 0) continue;

    const center = firstPos >= 0 ? firstPos : 0;
    const start = Math.max(0, center - Math.floor(windowChars * 0.25));
    const end = Math.min(sec.text.length, start + windowChars);
    const snippet = sec.text.slice(start, end).trim();
    if (snippet.length >= 40) {
      scoredHits.push({
        sectionIndex: sec.index,
        locator: sec.locator,
        snippet,
        score,
      });
    }
  }

  scoredHits.sort((a, b) => b.score - a.score);
  return scoredHits.slice(0, maxHits).map(({ sectionIndex, locator, snippet }) => ({
    sectionIndex,
    locator,
    snippet,
  }));
}

async function analyzeSingleChunk(params: {
  requester: HttpRequester;
  config: PluginConfig;
  title: string;
  chunk: SemanticChunk;
}): Promise<ChunkNote> {
  const { requester, config, title, chunk } = params;

  const system = `你是一位严谨的研究工程师，正在执行长技术文档的「分段阅读笔记提取（Map 阶段）」。
只根据提供的当前分区原文片段提取客观事实，严禁编造、严禁跨分区猜想、严禁给出 S/A/B/C 分级或总分。
每条关键发现尽量注明所属 segment id（如 [body_03]）并附带 10-35 字原文关键词或短语以便后续核对。
输出严格 JSON：
{"summary":"本分区1-2句实质核心概括","mechanisms":["具体方法、架构、算法或系统机制"],"evidence_and_ablations":["具体实验设置、定量对比、消融结论或真实系统验证"],"limitations":["作者提及或原文可见的局限、失败模式或前提边界"],"reusable_insights":["可迁移的设计原则、工程技巧或判断框架"]}`;

  const user = JSON.stringify({
    documentTitle: title,
    chunk: chunk.label,
    sectionRange: chunk.sectionRange,
    segments: chunk.segments.map(({ id, locator, text }) => ({ id, locator, text })),
  });

  const { content } = await callJsonCompletion({
    requester,
    config,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature: 0.1,
  });

  const obj = extractJsonObject(content);
  const toList = (v: unknown): string[] =>
    Array.isArray(v)
      ? v
          .map((x) => String(x ?? "").trim())
          .filter(Boolean)
          .slice(0, 5)
      : [];

  return {
    chunkIndex: chunk.chunkIndex,
    label: chunk.label,
    summary: String(obj.summary ?? "").trim().slice(0, 260),
    mechanisms: toList(obj.mechanisms),
    evidenceFindings: toList(obj.evidence_and_ablations ?? obj.evidenceFindings),
    limitations: toList(obj.limitations),
    reusableInsights: toList(obj.reusable_insights ?? obj.reusableInsights),
    segmentIds: chunk.segments.map((s) => s.id),
  };
}

/**
 * Full Long-Document Value Audit Pipeline:
 * Map (parallel segmented reading) -> Bounded Read-Only Agent Loop (read_section / search_document) -> Reduce (v2 deterministic verification & grading).
 */
export async function runLongDocSegmentedAgentAudit(
  params: LongDocAuditParams,
): Promise<LongDocAuditResult> {
  const {
    requester,
    config,
    title,
    itemType,
    baseEvidence,
    fullSections,
    customGuidance,
    maxChunks = 4,
    maxAgentSteps = 2,
    onProgress,
  } = params;

  const trace: string[] = [];
  const totalChars = fullSections.reduce((s, x) => s + x.text.length, 0);
  trace.push(`解析全篇 ${fullSections.length} 节（约 ${(totalChars / 1000).toFixed(0)}k 字，已剔除目录与参考文献）`);

  // 1) Partition into semantic chunks & initialize verbatim evidencePool
  const { chunks, bodySegments } = buildSemanticChunks(fullSections, maxChunks, 6800);
  const evidencePool: ValueEvidenceSegment[] = [
    ...baseEvidence.segments.filter((s) => s.kind !== "body"),
    ...bodySegments,
  ];
  let nextBodyNum = bodySegments.length + 1;

  // 2) MAP Phase: Parallel segmented evaluation (concurrency <= 3)
  onProgress?.(`长文分段研读 0/${chunks.length} 区（全篇 ${fullSections.length} 节）...`);
  const chunkNotes: ChunkNote[] = new Array(chunks.length);
  let chunksDone = 0;
  let cursor = 0;

  const mapWorker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= chunks.length) return;
      const ch = chunks[idx]!;
      try {
        chunkNotes[idx] = await analyzeSingleChunk({
          requester,
          config,
          title,
          chunk: ch,
        });
      } catch {
        chunkNotes[idx] = {
          chunkIndex: ch.chunkIndex,
          label: ch.label,
          summary: `${ch.sectionRange}（分段摘要跳过，原文段已入池）`,
          mechanisms: [],
          evidenceFindings: [],
          limitations: [],
          reusableInsights: [],
          segmentIds: ch.segments.map((s) => s.id),
        };
      } finally {
        chunksDone++;
        onProgress?.(`长文分段研读 ${chunksDone}/${chunks.length} 区...`);
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(3, chunks.length) }, () => mapWorker()),
  );
  trace.push(`并行分段提纯 ${chunks.length} 个语义分区（覆盖首尾全文与附录）`);

  // 3) Build compact Full Outline for the Bounded Agent Loop
  const outline = fullSections.map((s) => ({
    section_index: s.index,
    locator: s.locator,
    chars: s.text.length,
  }));

  // Reuse v2 base standalone prompt principles so values & anchors stay 100% consistent
  const currentEvidence = (): ValueEvidence => ({
    coverage: "sufficient",
    issues: Array.from(new Set(baseEvidence.issues.filter((x) => x !== "pending_index"))),
    segments: evidencePool,
  });

  const baseTarget: ValueTarget = {
    title,
    itemType,
    evidence: currentEvidence(),
  };
  const v2PromptBase = buildStandaloneValuePromptV2(baseTarget, customGuidance);

  const agentSystem = [
    v2PromptBase.system,
    `## 长文综合与有界只读查证协议（Bounded Read-Only Agent Loop）
你已获得这篇长文档的：
1) 完整章节大纲（outline）；
2) 全部 ${chunks.length} 个语义分区的独立分段研读笔记（chunk_notes）；
3) 已登记的可逐字引用证据段池（evidence_segments，编号 body_01..body_NN）。

在提交最终综合审计前，如果你发现关键消融表、延迟/性能对比、架构细节或失败分析在当前已登记片段中尚未看全，你最多可以进行 ${maxAgentSteps} 轮只读翻阅：

可用 JSON 动作（每次只返回一个严格 JSON 对象，禁止额外文本）：
- 动作 A（精读完整章节）：
  {"action":"read_section","section_index":6,"offset":0,"reason":"说明想核实什么具体机制或数据"}
- 动作 B（全文关键词检索）：
  {"action":"search_document","query":"ablation","reason":"说明想查什么对照或边界"}
- 动作 C（证据充分，提交最终 v2 综合审计）：
  {"action":"submit_audit","audit": <严格遵守上方 JSON Schema 的 ValueAudit 对象>}

铁律：
- submit_audit.audit 中所有 refs[].id 与 refs[].quote 必须直接逐字摘自 evidence_segments[].text（包括你刚才翻阅/检索新加入的 body_xx），严禁直接抄写 chunk_notes 里的概括短语或省略拼接句子！
- 不要重复翻阅已经足够清楚的内容；一旦关键机制、实证/消融与局限边界都已核实，立即 submit_audit。`,
  ].join("\n\n");

  // Keep initial user payload focused: outline + chunk_notes + registered segments (capped smartly)
  const initialUserPayload = {
    title,
    itemType,
    totalSections: fullSections.length,
    totalChars,
    outline,
    chunk_notes: chunkNotes,
    evidence_segments: evidencePool.map(({ id, kind, locator, text }) => ({
      id,
      kind,
      locator,
      text: text.slice(0, 1400),
    })),
  };

  // Sync truncated texts back into an exact lookup pool for the prompt so LLM only quotes what it saw,
  // while keeping full texts in evidencePool so substring verification always succeeds.
  const messages: Array<{ role: string; content: string }> = [
    { role: "system", content: agentSystem },
    {
      role: "user",
      content:
        "请综合各分段研读结果，按需最多翻阅关键章节或搜索消融/局限原文，最后通过 submit_audit 提交高质量 v2 学习价值审计。\n" +
        JSON.stringify(initialUserPayload),
    },
  ];

  let lastModel = config.llmModel.trim();
  let agentStepsUsed = 0;
  let schemaRepairUsed = 0;
  const maxSchemaRepairs = 2;

  for (let turn = 0; turn < maxAgentSteps + 5; turn++) {
    const mustSubmit = agentStepsUsed >= maxAgentSteps;
    if (mustSubmit && turn === maxAgentSteps) {
      messages.push({
        role: "user",
        content:
          "已达到翻阅步数上限，请立即综合已掌握的全部证据段，返回 {\"action\":\"submit_audit\",\"audit\":{...}}（确保所有 refs[].id 与 quote 直接逐字复制自 evidence_segments[].text，切勿抄写 chunk_notes 概括语；4/5分项需至少2条不同短引，不含 tier/score）。",
      });
    }

    onProgress?.(
      agentStepsUsed === 0
        ? "Agent 综合研判（检查是否需要定向翻阅关键章节）..."
        : `Agent 深度查证第 ${agentStepsUsed} 轮 → 综合裁决...`,
    );

    const { content, model } = await callJsonCompletion({
      requester,
      config,
      messages,
      temperature: schemaRepairUsed > 0 ? 0 : config.llmTemperature,
    });
    lastModel = model;

    let obj: Record<string, unknown>;
    try {
      obj = extractJsonObject(content);
    } catch (parseErr) {
      if (schemaRepairUsed < maxSchemaRepairs) {
        schemaRepairUsed++;
        messages.push({ role: "assistant", content });
        messages.push({
          role: "user",
          content: `返回内容不是合法 JSON（${String(parseErr)}）。请仅返回一个严格 JSON 对象（action=submit_audit）。`,
        });
        continue;
      }
      throw parseErr;
    }

    const action = String(obj.action ?? "").trim().toLowerCase();

    // Tool 1: read_section
    if (!mustSubmit && action === "read_section") {
      agentStepsUsed++;
      const secIdx = Number(obj.section_index ?? obj.sectionIndex);
      const offset = Math.max(0, Number(obj.offset ?? 0) || 0);
      const reason = String(obj.reason ?? "").trim();
      const targetSec = fullSections.find((s) => s.index === secIdx);

      let toolReply: Record<string, unknown>;
      if (!targetSec) {
        toolReply = {
          ok: false,
          error: `未找到 section_index=${secIdx}，有效范围为 0..${fullSections.length - 1}`,
        };
      } else {
        const slice = targetSec.text.slice(offset, offset + 3200).trim();
        const segId = `body_${String(nextBodyNum++).padStart(2, "0")}`;
        const newSeg: ValueEvidenceSegment = {
          id: segId,
          kind: "body",
          locator: offset > 0 ? `${targetSec.locator} (续)` : targetSec.locator,
          text: slice,
        };
        evidencePool.push(newSeg);
        trace.push(`Agent 精读 [${targetSec.locator}]${reason ? `（${reason.slice(0, 28)}）` : ""}`);
        onProgress?.(`Agent 精读「${targetSec.locator.slice(0, 24)}」...`);
        toolReply = {
          ok: true,
          added_segment: newSeg,
          has_more_chars: offset + 3200 < targetSec.text.length,
        };
      }

      messages.push({ role: "assistant", content });
      messages.push({
        role: "user",
        content: `工具 read_section 返回结果（已加入 evidence_segments，可直接引用其 id 与 quote）：\n${JSON.stringify(toolReply)}`,
      });
      continue;
    }

    // Tool 2: search_document
    if (!mustSubmit && action === "search_document") {
      agentStepsUsed++;
      const query = String(obj.query ?? "").trim();
      const reason = String(obj.reason ?? "").trim();
      const hits = searchFullSections(fullSections, query, 3, 1200);
      const added: ValueEvidenceSegment[] = [];
      for (const hit of hits) {
        const seg: ValueEvidenceSegment = {
          id: `body_${String(nextBodyNum++).padStart(2, "0")}`,
          kind: "body",
          locator: hit.locator,
          text: hit.snippet,
        };
        evidencePool.push(seg);
        added.push(seg);
      }
      trace.push(
        `Agent 全文检索 "${query.slice(0, 24)}"（命中 ${added.length} 处${reason ? ` · ${reason.slice(0, 20)}` : ""}）`,
      );
      onProgress?.(`Agent 全文检索 "${query.slice(0, 18)}"（命中 ${added.length} 处）...`);

      messages.push({ role: "assistant", content });
      messages.push({
        role: "user",
        content: `工具 search_document 返回 ${added.length} 条命中并已加入 evidence_segments（可直接引用 id 与 quote）：\n${JSON.stringify({ query, added_segments: added })}`,
      });
      continue;
    }

    // Tool 3 (or direct ValueAudit JSON): submit_audit
    const rawAudit = action === "submit_audit" && obj.audit ? obj.audit : obj;
    const assembled = currentEvidence();
    try {
      const audit = parseValueAuditStrict(rawAudit);
      const gradeResult = finalizeValueAudit(audit, assembled, {
        requireTwoQuotesForHighMarks: true,
      });
      trace.push("完成原文逐字引文核验与五维确定性算分");
      return {
        audit,
        result: gradeResult,
        model: lastModel,
        assembledEvidence: assembled,
        trace,
      };
    } catch (valErr) {
      const msg = valErr instanceof Error ? valErr.message : String(valErr);
      if (schemaRepairUsed < maxSchemaRepairs) {
        schemaRepairUsed++;
        messages.push({ role: "assistant", content });
        messages.push({
          role: "user",
          content: `submit_audit 校验未通过（原因：${msg}）。请仅修正报错对应的引文或字段后立即重新返回 {"action":"submit_audit","audit":{...}}：务必直接从 evidence_segments[].text 原样逐字复制 quote（禁止抄写 chunk_notes 概括短语或改动标点/省略词），4/5分项需至少2条不同短引，严禁返回 tier/score/reading_plan。`,
        });
        continue;
      }
      // Relax only the 2-quote rule on second pass while keeping verbatim substring check 100% strict
      const audit = parseValueAuditStrict(rawAudit);
      const gradeResult = finalizeValueAudit(audit, assembled, {
        requireTwoQuotesForHighMarks: false,
      });
      trace.push("完成原文逐字引文核验与五维确定性算分");
      return {
        audit,
        result: gradeResult,
        model: lastModel,
        assembledEvidence: assembled,
        trace,
      };
    }
  }

  throw new Error("长文 Agent 综合评估未在步数上限内提交合法结果");
}
