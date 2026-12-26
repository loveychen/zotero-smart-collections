const EN_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "when", "while",
  "of", "in", "on", "at", "to", "for", "from", "by", "with", "about", "against",
  "between", "into", "through", "during", "before", "after", "above", "below",
  "up", "down", "out", "off", "over", "under", "again", "further", "once",
  "here", "there", "where", "why", "how", "all", "any", "both", "each", "few",
  "more", "most", "other", "some", "such", "no", "nor", "not", "only", "own",
  "same", "so", "than", "too", "very", "can", "will", "just", "should", "now",
  "is", "am", "are", "was", "were", "be", "been", "being", "have", "has", "had",
  "having", "do", "does", "did", "doing", "would", "could", "might", "must",
  "this", "that", "these", "those", "it", "its", "they", "them", "their", "we",
  "our", "you", "your", "he", "she", "his", "her", "which", "who", "whom", "what",
  "as", "also", "using", "used", "use", "via", "based", "toward", "towards",
  "paper", "study", "work", "method", "methods", "approach", "approaches",
  "propose", "proposed", "show", "shows", "demonstrate", "results", "however",
  "new", "novel", "first", "two", "one", "three", "can", "may", "well", "many",
  "often", "make", "makes", "made", "et", "al", "fig", "table", "section", "http",
  "https", "www", "com", "org", "arxiv", "pdf", "html",
]);

const ZH_STOPWORDS = new Set([
  "的", "了", "在", "是", "我", "有", "和", "就", "不", "人", "都", "一", "一个",
  "上", "也", "很", "到", "说", "要", "去", "你", "会", "着", "没有", "看", "好",
  "自己", "这", "那", "与", "及", "对", "中", "为", "以", "从", "而", "于", "将",
  "由", "被", "把", "并", "或", "但", "其", "之", "等", "可以", "通过", "进行",
  "使用", "基于", "提出", "本文", "研究", "方法", "问题", "结果", "分析", "如何",
]);

// Technical tokens that should never be aggressively stemmed
const PROTECTED_TECH_TERMS = new Set([
  "ai", "ml", "dl", "rl", "nlp", "ir", "cv", "llm", "llms", "vlm", "vla", "rag",
  "kv", "moe", "mla", "dpo", "grpo", "ppo", "rlhf", "rlvr", "sft", "peft", "lora",
  "qlora", "ptq", "qat", "cot", "tot", "rsi", "mcp", "gui", "os", "api", "sdk",
  "lsp", "gpu", "npu", "cpu", "cuda", "triton", "vllm", "sglang", "rope", "icl",
  "sdlc", "epd", "ddia", "eval", "evals", "agent", "agents", "agentic", "skill",
  "skills", "harness", "memory", "context", "attention", "transformer", "mamba",
  "diffusion", "gan", "vae", "flow", "embedding", "embeddings", "rerank", "reranking",
  "bm25", "tfidf", "knn", "ann", "hnsw", "faiss", "graph", "kg", "sql", "nosql",
  "bias", "loss", "lens", "basis", "axis", "analysis", "synthesis", "hypothesis",
  "redis", "keras", "pandas", "numpy", "pytorch", "jax", "linux", "macos",
]);

/**
 * Lightweight, safe English stemmer designed for scientific/engineering text.
 * Avoids distorting technical acronyms and domain nouns.
 */
export function lightStemEnglish(word: string): string {
  if (word.length <= 3 || PROTECTED_TECH_TERMS.has(word)) {
    return word;
  }
  if (/^\d/.test(word)) {
    return word;
  }

  let w = word;
  if (w.endsWith("ies") && w.length > 5) {
    w = w.slice(0, -3) + "y";
  } else if (w.endsWith("sses") && w.length > 5) {
    w = w.slice(0, -2);
  } else if (w.endsWith("ations") && w.length > 8) {
    w = w.slice(0, -6) + "ate";
  } else if (w.endsWith("ation") && w.length > 7) {
    w = w.slice(0, -5) + "ate";
  } else if (w.endsWith("ings") && w.length > 6) {
    w = w.slice(0, -4);
  } else if (w.endsWith("ing") && w.length > 5) {
    const base = w.slice(0, -3);
    if (base.length >= 3) {
      w = base.length >= 4 && base[base.length - 1] === base[base.length - 2]
        ? base.slice(0, -1)
        : base;
    }
  } else if (w.endsWith("ed") && w.length > 5 && !w.endsWith("eed")) {
    const base = w.slice(0, -2);
    if (base.length >= 3) {
      w = base.length >= 4 && base[base.length - 1] === base[base.length - 2]
        ? base.slice(0, -1)
        : base;
    }
  } else if (w.endsWith("es") && w.length > 4 && /(ch|sh|x|z|s)es$/.test(w)) {
    w = w.slice(0, -2);
  } else if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is") && w.length > 4) {
    w = w.slice(0, -1);
  }

  return w.length >= 2 ? w : word;
}

/**
 * Split camelCase / PascalCase / acronyms like LongMemEval or KV-Cache into sub-tokens.
 */
function splitCompoundLatin(raw: string): string[] {
  const parts: string[] = [];
  // Insert spaces on camelCase and acronym boundaries: "LongMemEval" -> "Long Mem Eval", "LLMsEval" -> "LLMs Eval"
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[-_/.:+]+/g, " ");

  const pieces = spaced.split(/\s+/).filter(Boolean);
  for (const piece of pieces) {
    const lower = piece.toLowerCase();
    if (lower.length >= 2 && !EN_STOPWORDS.has(lower)) {
      parts.push(lightStemEnglish(lower));
    }
  }

  // Also preserve compact alphanumeric form for domain terms like "longmemeval", "kvcache", "rlvr"
  const compact = raw.replace(/[-_]/g, "").toLowerCase();
  if (
    compact.length >= 3 &&
    compact.length <= 28 &&
    pieces.length > 1 &&
    !EN_STOPWORDS.has(compact)
  ) {
    parts.push(compact);
  }

  return parts;
}

function addWeight(map: Map<string, number>, term: string, weight: number): void {
  if (!term) return;
  map.set(term, (map.get(term) ?? 0) + weight);
}

/**
 * Bilingual zero-dependency tokenizer returning weighted term counts.
 * - English/Latin: compound-aware splitting + light stemming + bigrams for key phrases (optional)
 * - Chinese (Han): overlapping bigrams (weight 1.0) + unigrams (weight 0.25)
 */
export function tokenizeWeighted(
  text: string,
  options: { includeEnBigrams?: boolean; maxTokens?: number } = {},
): Map<string, number> {
  const weights = new Map<string, number>();
  if (!text) return weights;

  const { includeEnBigrams = false, maxTokens = 4000 } = options;
  let emitted = 0;

  // Match contiguous Latin/digit/hyphenated spans OR contiguous CJK Han spans
  const regex = /[A-Za-z0-9]+(?:[-_./+][A-Za-z0-9]+)*|[\u4e00-\u9fff]+/g;
  const enStream: string[] = [];

  for (const match of text.matchAll(regex)) {
    if (emitted >= maxTokens) break;
    const token = match[0];
    if (!token) continue;

    if (token.charCodeAt(0) >= 0x4e00 && token.charCodeAt(0) <= 0x9fff) {
      // Chinese Han block
      const chars = Array.from(token);
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i]!;
        if (!ZH_STOPWORDS.has(ch)) {
          addWeight(weights, ch, 0.25);
          emitted++;
        }
        if (i + 1 < chars.length) {
          const bi = ch + chars[i + 1]!;
          if (!ZH_STOPWORDS.has(bi)) {
            addWeight(weights, bi, 1.0);
            emitted++;
          }
        }
      }
      enStream.length = 0;
    } else {
      // Skip pure long numbers (years like 2025/2026 are low value for topic routing)
      if (/^\d+$/.test(token)) {
        enStream.length = 0;
        continue;
      }
      const subTokens = splitCompoundLatin(token);
      for (const st of subTokens) {
        addWeight(weights, st, 1.0);
        emitted++;
        if (includeEnBigrams) {
          enStream.push(st);
        }
      }
    }
  }

  if (includeEnBigrams && enStream.length >= 2) {
    const cap = Math.min(enStream.length - 1, 120);
    for (let i = 0; i < cap; i++) {
      const a = enStream[i]!;
      const b = enStream[i + 1]!;
      if (a !== b && a.length >= 2 && b.length >= 2) {
        addWeight(weights, `${a}_${b}`, 0.5);
      }
    }
  }

  return weights;
}

/**
 * Normalize a title for near-duplicate detection.
 */
export function normalizeTitleForDup(title: string): string {
  return title
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
    .trim();
}

export function titleTokenSimilarity(titleA: string, titleB: string): number {
  const a = normalizeTitleForDup(titleA);
  const b = normalizeTitleForDup(titleB);
  if (!a || !b) return 0;
  if (a === b) return 1;

  const setA = new Set(tokenizeWeighted(a).keys());
  const setB = new Set(tokenizeWeighted(b).keys());
  if (setA.size === 0 || setB.size === 0) return 0;

  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function extractArxivId(text?: string): string | null {
  if (!text) return null;
  const m = text.match(/\b(\d{4}\.\d{4,5})(?:v\d+)?\b/);
  return m ? m[1]! : null;
}

export function extractArxivIdWithVersion(
  text?: string,
): { id: string; version: number | null } | null {
  if (!text) return null;
  const m = text.match(/\b(\d{4}\.\d{4,5})(?:v(\d+))?\b/i);
  if (!m || !m[1]) return null;
  return {
    id: m[1],
    version: m[2] ? Number(m[2]) : null,
  };
}

export function extractAllArxivIds(text?: string): string[] {
  if (!text) return [];
  const matches = text.matchAll(/\b(\d{4}\.\d{4,5})(?:v\d+)?\b/gi);
  const out = new Set<string>();
  for (const m of matches) {
    if (m[1]) out.add(m[1]);
  }
  return Array.from(out);
}
