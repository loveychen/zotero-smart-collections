import type { ItemDocument } from "../core/types.ts";
import type {
  ValueEvidence,
  ValueEvidenceCoverage,
  ValueEvidenceIssue,
  ValueEvidenceSegment,
} from "../core/value-v2.ts";

// =============================================================================
// 1. Block-level Contamination Detection & Safe HTML Extraction
// =============================================================================

export interface CleanTextCheck {
  clean: boolean;
  issues: ValueEvidenceIssue[];
  text: string;
}

/**
 * Detect block-level contamination (CSS dumps, base64 payloads, mojibake encoding errors,
 * repetitive web chrome) WITHOUT falsely rejecting technical tutorials, code blocks, or formulas.
 */
export function inspectTextContamination(raw: string): CleanTextCheck {
  const issues: ValueEvidenceIssue[] = [];
  if (!raw || !raw.trim()) {
    return { clean: false, issues: ["unreadable"], text: "" };
  }

  let text = raw
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/\x0c/g, "\n")
    .replace(/\ufb00/g, "ff")
    .replace(/\ufb01/g, "fi")
    .replace(/\ufb02/g, "fl")
    .replace(/\ufb03/g, "ffi")
    .replace(/\ufb04/g, "ffl")
    .replace(/\u00ad/g, "")
    .replace(/([A-Za-z])-\n([a-z])/g, "$1$2");

  // Repair widespread PDF OCR letter-spacing (e.g. "K n o w l e d g e" / "w e r e")
  const spacedLetterHits = text.match(/\b[A-Za-z](?: [A-Za-z]){2,}\b/g);
  if (spacedLetterHits && spacedLetterHits.length >= 25) {
    text = text.replace(/\b[A-Za-z](?: [A-Za-z]){2,}\b/g, (m) => m.replace(/ /g, ""));
  }

  // 1) Strip long inline base64 / data URI blobs
  const dataUriRe = /data:[a-z0-9/+.-]+;base64,[A-Za-z0-9+/=]{256,}/gi;
  if (dataUriRe.test(text)) {
    text = text.replace(dataUriRe, " ");
    issues.push("chrome");
  }

  // 2) Check replacement character / mojibake ratio (>1% indicates broken encoding)
  const replacementCount = (text.match(/\uFFFD/g) ?? []).length;
  const controlCount = (text.match(/[\u0001-\u0008\u000B\u000C\u000E-\u001F]/g) ?? []).length;
  if (text.length > 60 && (replacementCount + controlCount) / text.length > 0.01) {
    issues.push("encoding");
  }

  // 3) Block-level CSS dump detection:
  //    Filter out lines/blocks dominated by chained CSS selectors & property rules
  const cssRuleBlockRe =
    /(?:[.#@a-zA-Z*][^{}\n]{0,80}\{\s*[a-z-]+\s*:\s*[^;{}]{1,120};[\s\S]{0,400}?\}\s*){3,}/g;
  const cssMatches = text.match(cssRuleBlockRe);
  if (cssMatches) {
    const cssChars = cssMatches.reduce((sum, m) => sum + m.length, 0);
    if (cssChars >= 180) {
      issues.push("css");
      text = text.replace(cssRuleBlockRe, "\n");
    }
  }

  // Also check dense single-line minified CSS (e.g. a{color:red;}b{margin:0;}...)
  const denseCssPairs = (text.match(/[a-z-]{2,24}\s*:\s*[^;{}\n]{1,60};/gi) ?? []).length;
  const proseSentences = (text.match(/[.!?。！？]\s+[A-Z\u4e00-\u9fff]/g) ?? []).length;
  if (denseCssPairs >= 18 && proseSentences <= 2 && text.length > 0) {
    const braceRatio = ((text.match(/[{}]/g) ?? []).length * 20) / Math.max(1, text.length);
    if (braceRatio > 0.28) {
      if (!issues.includes("css")) issues.push("css");
      // Drop lines that look like pure minified CSS rules
      const keptLines = text
        .split("\n")
        .filter((line) => {
          const pairs = (line.match(/[a-z-]{2,24}\s*:\s*[^;{}]{1,60};/gi) ?? []).length;
          const braces = (line.match(/[{}]/g) ?? []).length;
          return !(pairs >= 4 && braces >= 4);
        });
      text = keptLines.join("\n");
    }
  }

  const normalized = text
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const usable =
    normalized.length >= 60 &&
    !issues.includes("encoding") &&
    // Guard against residual pure CSS noise after stripping
    !(issues.includes("css") && normalized.length < 180);

  return {
    clean: usable,
    issues,
    text: normalized,
  };
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff
        ? String.fromCodePoint(code)
        : " ";
    });
}

export interface ParsedHtmlDocument {
  text: string;
  sections: Array<{ locator: string; text: string }>;
  isAbstractOnlyPage: boolean;
  issues: ValueEvidenceIssue[];
}

/**
 * Safe HTML extraction:
 * - In Zotero/browser environments, uses offline DOMParser (no scripts, no network requests)
 *   to remove head/script/style/nav/footer/svg BEFORE reading semantic blocks.
 * - Recognizes arXiv /abs/ abstract pages vs /html/ full papers (article.ltx_document).
 * - In headless Node/test environments, strips complete AND unclosed <style>/<script> tags
 *   across the ENTIRE string BEFORE any truncation (eliminating the 120KB CSS leak bug).
 */
export function extractCleanHtmlDocument(rawHtml: string, url?: string): ParsedHtmlDocument {
  const issues: ValueEvidenceIssue[] = [];
  if (!rawHtml || !rawHtml.trim()) {
    return { text: "", sections: [], isAbstractOnlyPage: false, issues: ["unreadable"] };
  }

  const isArxivAbsUrl = Boolean(url && /arxiv\.org\/abs\//i.test(url));

  // Preferred path: real offline DOMParser inside Zotero Gecko window
  const DOMParserCtor = (globalThis as any).DOMParser;
  if (typeof DOMParserCtor === "function") {
    try {
      const parser = new DOMParserCtor();
      const doc: Document = parser.parseFromString(rawHtml, "text/html");

      // Check arXiv /abs/ page explicitly before stripping
      const arxivAbsEl = doc.querySelector("blockquote.abstract");
      const hasArxivFulltext = Boolean(doc.querySelector("article.ltx_document"));
      if ((isArxivAbsUrl || (arxivAbsEl && /arxiv/i.test(doc.title || ""))) && !hasArxivFulltext) {
        const absText = (arxivAbsEl?.textContent ?? "")
          .replace(/^Abstract:\s*/i, "")
          .replace(/\s+/g, " ")
          .trim();
        return {
          text: absText,
          sections: absText ? [{ locator: "arXiv Abstract", text: absText }] : [],
          isAbstractOnlyPage: true,
          issues: ["chrome"],
        };
      }

      const noiseNodes = doc.querySelectorAll(
        "head,script,style,noscript,template,nav,footer,form,iframe,svg,aside.ltx_page_navbar,.ltx_page_footer,.ltx_TOC,.sr-only",
      );
      if (noiseNodes.length > 0) {
        for (const node of Array.from(noiseNodes)) {
          node.remove();
        }
      }

      const root =
        doc.querySelector("article.ltx_document") ??
        doc.querySelector("article") ??
        doc.querySelector("main") ??
        doc.body;

      if (root) {
        const blocks = Array.from(
          root.querySelectorAll("h1,h2,h3,h4,p,li,pre,blockquote,figcaption,tr"),
        ).filter((node) => !node.parentElement?.closest("li,pre,blockquote,tr"));

        const sections: Array<{ locator: string; text: string }> = [];
        let currentLocator = "正文";
        let currentBuf: string[] = [];

        const flush = (): void => {
          const joined = currentBuf.join("\n").trim();
          if (joined) {
            sections.push({ locator: currentLocator, text: joined });
          }
          currentBuf = [];
        };

        for (const node of blocks) {
          const tag = node.tagName.toLowerCase();
          const txt = (node.textContent ?? "").replace(/\s+/g, " ").trim();
          if (!txt) continue;

          if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4") {
            flush();
            currentLocator = txt.slice(0, 72);
          } else {
            currentBuf.push(txt);
          }
        }
        flush();

        const combined = sections.map((s) => `${s.locator}\n${s.text}`).join("\n\n");
        const rawRootText = (root.textContent ?? "").replace(/[ \t]+/g, " ").trim();

        // Handle React / X Articles / WeChat / Notion pages that wrap body paragraphs in <div>/<span>
        // instead of <p>: if semantic block tags captured < 45% of root text, extract leaf block elements.
        let finalSections = sections;
        let finalCombined = combined;
        if (rawRootText.length >= 500 && combined.length < rawRootText.length * 0.45) {
          const divBlocks = Array.from(
            root.querySelectorAll("h1,h2,h3,h4,p,li,pre,blockquote,figcaption,tr,div,section"),
          ).filter((node) => {
            const tag = node.tagName.toLowerCase();
            if (tag === "div" || tag === "section") {
              // Only keep leaf-like block containers that do not contain nested block containers
              return !node.querySelector("h1,h2,h3,h4,p,li,pre,blockquote,figcaption,tr,div,section");
            }
            return !node.parentElement?.closest("li,pre,blockquote,tr");
          });
          const divLines: string[] = [];
          for (const node of divBlocks) {
            const tag = node.tagName.toLowerCase();
            const txt = (node.textContent ?? "").replace(/\s+/g, " ").trim();
            if (!txt) continue;
            if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4") {
              divLines.push(`\n## ${txt}`);
            } else {
              divLines.push(txt);
            }
          }
          const divJoined = divLines.join("\n").trim();
          const divChecked = inspectTextContamination(divJoined);
          if (divChecked.clean && divChecked.text.length > combined.length) {
            finalCombined = divChecked.text;
            finalSections = splitPlainTextIntoSections(divChecked.text);
          }
        }

        const checked = inspectTextContamination(finalCombined);
        const mergedIssues = Array.from(new Set([...issues, ...checked.issues]));
        return {
          text: checked.text,
          sections: checked.clean
            ? finalSections
                .map((s) => ({
                  locator: s.locator,
                  text: inspectTextContamination(s.text).text,
                }))
                .filter((s) => s.text.length >= 20)
            : [],
          isAbstractOnlyPage: false,
          issues: mergedIssues,
        };
      }
    } catch {
      // Fall through to deterministic regex-stateful stripper
    }
  }

  // Fallback path (Node tests / environments without DOMParser):
  // Always strip FULL document BEFORE any slicing so huge <style>/<script> blocks NEVER leak!
  const cappedRaw = rawHtml.length > 4_000_000 ? rawHtml.slice(0, 4_000_000) : rawHtml;
  const hadStyleOrScript = /<(?:style|script)\b/i.test(cappedRaw);

  if (isArxivAbsUrl && !/class=["'][^"']*ltx_document/i.test(cappedRaw)) {
    const absMatch = cappedRaw.match(/<blockquote[^>]*class=["'][^"']*abstract[^"']*["'][^>]*>([\s\S]*?)<\/blockquote>/i);
    if (absMatch && absMatch[1]) {
      const cleanedAbs = decodeHtmlEntities(absMatch[1].replace(/<[^>]+>/g, " "))
        .replace(/^Abstract:\s*/i, "")
        .replace(/\s+/g, " ")
        .trim();
      return {
        text: cleanedAbs,
        sections: cleanedAbs ? [{ locator: "arXiv Abstract", text: cleanedAbs }] : [],
        isAbstractOnlyPage: true,
        issues: ["chrome"],
      };
    }
  }

  let cleaned = cappedRaw
    .replace(/<!--[\s\S]*?-->/g, " ")
    // Remove complete AND unclosed <head>/<style>/<script>/<noscript>/<template>/<svg>/<nav>/<footer>
    .replace(/<style\b[^>]*>[\s\S]*?(?:<\/style>|$)/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script>|$)/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?(?:<\/noscript>|$)/gi, " ")
    .replace(/<template\b[^>]*>[\s\S]*?(?:<\/template>|$)/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?(?:<\/svg>|$)/gi, " ")
    .replace(/<head\b[^>]*>[\s\S]*?(?:<\/head>|$)/gi, " ")
    .replace(/<(?:nav|footer|form)\b[^>]*>[\s\S]*?<\/(?:nav|footer|form)>/gi, " ");

  // Preserve headings and block breaks for section segmentation
  cleaned = cleaned
    .replace(/<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi, "\n\n## $2\n")
    .replace(/<\/(?:p|div|li|section|article|blockquote|pre|tr|figcaption)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  cleaned = decodeHtmlEntities(cleaned)
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const checked = inspectTextContamination(cleaned);
  const allIssues = Array.from(new Set([...issues, ...checked.issues]));
  if (hadStyleOrScript && !checked.text && !allIssues.includes("css")) {
    allIssues.push("css");
  }

  const sections = splitPlainTextIntoSections(checked.text);
  return {
    text: checked.text,
    sections: checked.clean ? sections : [],
    isAbstractOnlyPage: false,
    issues: allIssues,
  };
}

/**
 * Legacy helper kept for notes / short HTML snippets.
 */
function stripHtml(html: string): string {
  return extractCleanHtmlDocument(html).text;
}

// =============================================================================
// 2. Section-Aware Sampling (Preserves Methods, Experiments, Limitations & Appendix!)
// =============================================================================

const SECTION_HEADING_RE =
  /^(?:##\s+.+|(?:\d+(?:\.\d+)*\.?\s+|[A-Z]\.\d*\s+|§\s*\d+(?:\.\d+)*\s+)(?:[A-Z\u4e00-\u9fff].{1,82})|Appendix(?:\s+[A-Z0-9][^\n]{0,70})?|(?:Abstract|Introduction|Background|Related Work|Method(?:ology|s)?|Architecture|Design|Approach|System|Experiments?|Evaluation|Results?|Ablation(?:s)?|Analysis|Discussion|Limitations?|Failure(?:s)?|Conclusion(?:s)?|References|Bibliography|摘要|引言|背景|方法|架构|设计|实验|评测|结果|消融|分析|讨论|局限|失败|结论|附录|参考文献)(?:\s*[:：\-].{0,40})?)$/i;

const KNOWN_SINGLE_WORD_HEADING_RE =
  /^(?:\d+(?:\.\d+)*\.?\s+)?(?:Abstract|Introduction|Background|Overview|Method|Methods|Methodology|Architecture|Design|Approach|Infrastructure|Infrastructures|Pre-?Training|Mid-?Training|Post-?Training|Training|Inference|Experiments?|Evaluation|Results?|Ablations?|Analysis|Discussion|Limitations?|Conclusion|Conclusions|Appendix|References|Bibliography|Acknowledgments?|Acknowledgements?|摘要|引言|背景|方法|架构|实验|评测|结果|消融|讨论|局限|结论|附录|参考文献)$/i;

// Matches Table-of-Contents lines such as:
//   "2 Architecture 4"
//   "2.1 MiniMax Sparse Attention 2 (MSA2) . . . . . . 4"
//   "Appendix 75"
const TOC_DOT_LEADER_RE = /(?:\.\s*){3,}\d{1,3}\s*$/;
const TOC_TRAILING_PAGE_RE =
  /^(?:(?:\d+(?:\.\d+)*\.?\s+[A-Z\u4e00-\u9fff].{2,80})|(?:Appendix|References|Bibliography))\s+\d{1,3}\s*$/i;

const REFERENCES_HEADING_RE = /^(?:##\s*)?(?:\d+\.?\s+)?(?:References|Bibliography|参考文献)\b/i;
const APPENDIX_HEADING_RE = /^(?:##\s*)?(?:[A-Z]\.?\s+|Appendix\b|Supplementary\b|附录)/i;
const METHOD_HEADING_RE = /method|approach|architecture|design|framework|algorithm|system|model|infrastructure|pre-?training|mid-?training|post-?training|inference|distillation|机制|方法|架构|设计|框架|训练|推理/i;
const EXPERIMENT_HEADING_RE = /experiment|evaluation|result|ablation|benchmark|empirical|case study|real-world|故障|根因|实验|评测|结果|消融|验证/i;
const LIMITATION_HEADING_RE = /limitation|failure|discussion|threat|boundary|conclusion|appendix|局限|失败|边界|讨论|结论|附录|复盘/i;

function isTocEntryLine(line: string): boolean {
  if (TOC_DOT_LEADER_RE.test(line)) return true;
  if (TOC_TRAILING_PAGE_RE.test(line)) {
    // Exclude genuine years like "2. Related Work 2024" (only treat 1..300 as TOC page numbers)
    const m = line.match(/\s(\d{1,3})\s*$/);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= 300) return true;
  }
  return false;
}

export function splitPlainTextIntoSections(
  rawText: string,
): Array<{ locator: string; text: string }> {
  const cleaned = rawText.replace(/\r\n/g, "\n").trim();
  if (!cleaned) return [];

  const rawLines = cleaned.split("\n");

  // 1) Detect repeated short lines (chart legend labels like "4 Neon", running headers/footers)
  const shortLineCounts = new Map<string, number>();
  for (const rl of rawLines) {
    const t = rl.trim();
    if (t.length > 0 && t.length <= 48) {
      shortLineCounts.set(t, (shortLineCounts.get(t) ?? 0) + 1);
    }
  }
  const repeatedNoiseLines = new Set<string>();
  for (const [line, cnt] of shortLineCounts) {
    if (cnt >= 3 && !KNOWN_SINGLE_WORD_HEADING_RE.test(line)) {
      repeatedNoiseLines.add(line);
    }
  }

  // 2) Detect and drop Table-of-Contents blocks (3+ TOC lines within a small window)
  const skipIndices = new Set<number>();
  const tocFlags = rawLines.map((rl) => isTocEntryLine(rl.trim()));
  for (let i = 0; i < rawLines.length; i++) {
    if (!tocFlags[i]) continue;
    let nearbyToc = 0;
    for (let j = Math.max(0, i - 4); j <= Math.min(rawLines.length - 1, i + 4); j++) {
      if (tocFlags[j]) nearbyToc++;
    }
    if (nearbyToc >= 3 || TOC_DOT_LEADER_RE.test(rawLines[i]!.trim())) {
      skipIndices.add(i);
    }
  }

  const isPlausibleHeading = (line: string): boolean => {
    if (line.length > 92 || line.length < 3) return false;
    if (repeatedNoiseLines.has(line)) return false;
    if (isTocEntryLine(line)) return false;
    if (!SECTION_HEADING_RE.test(line)) return false;
    if (line.startsWith("## ")) return true;
    if (KNOWN_SINGLE_WORD_HEADING_RE.test(line)) return true;

    // Guard against chart-legend false positives like "4 Neon" or "12 GPT":
    // Require either hierarchical numbering (2.1 / 3.2.1), explicit dot ("2. Architecture"),
    // or at least 2 words / >= 14 chars after a top-level integer.
    const numMatch = line.match(/^(\d+(?:\.\d+)*)(\.?)\s+(.+)$/);
    if (numMatch) {
      const numPart = numMatch[1]!;
      const hasDot = numMatch[2] === ".";
      const titlePart = numMatch[3]!.trim();
      const words = titlePart.split(/\s+/).filter(Boolean);
      // Reject bare "4 Neon" / "2 Gemini": single short word with no decimal/dot and not a known section name
      if (!numPart.includes(".") && !hasDot && words.length < 2 && titlePart.length < 14) {
        return false;
      }
      // Reject numbered numbers / table rows like "1 43.8 52.1"
      if (/^[\d.%+\-\s/]+$/.test(titlePart)) return false;
      // Reject abnormally high top-level section numbers (> 25) which are usually figure/table/chart ticks
      const topNum = Number(numPart.split(".")[0]);
      if (!Number.isFinite(topNum) || topNum < 1 || topNum > 25) return false;
    }
    return true;
  };

  const sections: Array<{ locator: string; text: string }> = [];
  let currentLocator = "开头正文";
  let buf: string[] = [];

  const flush = (): void => {
    const body = buf.join("\n").trim();
    if (body) {
      sections.push({ locator: currentLocator, text: body });
    }
    buf = [];
  };

  for (let i = 0; i < rawLines.length; i++) {
    if (skipIndices.has(i)) continue;
    const line = rawLines[i]!.trim();
    if (!line) {
      if (buf.length > 0 && buf[buf.length - 1] !== "") buf.push("");
      continue;
    }
    if (isPlausibleHeading(line)) {
      flush();
      currentLocator = line.replace(/^##\s*/, "").trim().slice(0, 78);
    } else {
      buf.push(line);
    }
  }
  flush();

  // Merge tiny sub-sections (< 120 chars of prose, e.g. empty parent heading right before subsection)
  // into their immediately following section so headings aren't orphaned.
  const merged: Array<{ locator: string; text: string }> = [];
  for (let i = 0; i < sections.length; i++) {
    const cur = sections[i]!;
    if (cur.text.length < 100 && i + 1 < sections.length) {
      const next = sections[i + 1]!;
      next.text = `${cur.locator}: ${cur.text}\n${next.text}`;
      continue;
    }
    merged.push(cur);
  }

  // If document had no recognized headings, chunk into evenly located segments
  if (merged.length <= 1 && cleaned.length > 1800) {
    const chunkCount = Math.min(8, Math.max(4, Math.ceil(cleaned.length / 8000)));
    const chunkSize = Math.ceil(cleaned.length / chunkCount);
    const chunked: Array<{ locator: string; text: string }> = [];
    for (let i = 0; i < chunkCount; i++) {
      const slice = cleaned.slice(i * chunkSize, (i + 1) * chunkSize).trim();
      if (slice) chunked.push({ locator: `正文 ${i + 1}/${chunkCount}`, text: slice });
    }
    return chunked;
  }

  return merged;
}

/**
 * Filter out References/Bibliography while KEEPING post-Reference Appendices,
 * returning clean indexed sections suitable for long-document segmented evaluation & agent reading.
 */
export function filterNonReferenceSections(
  bodySections: Array<{ locator: string; text: string }>,
): Array<{ index: number; locator: string; text: string }> {
  const out: Array<{ index: number; locator: string; text: string }> = [];
  let inReferences = false;
  for (const sec of bodySections) {
    if (REFERENCES_HEADING_RE.test(sec.locator)) {
      inReferences = true;
      continue;
    }
    if (inReferences && APPENDIX_HEADING_RE.test(sec.locator)) {
      inReferences = false;
    }
    if (inReferences) continue;
    const cleanText = sec.text.trim();
    if (cleanText.length >= 30) {
      out.push({ index: out.length, locator: sec.locator, text: cleanText });
    }
  }

  // If a long document (>=14k chars) yielded < 3 sections (e.g. PDF with unnumbered headings),
  // split oversized blocks into ~6k-char logical chunks so long-doc segmented analysis activates.
  const totalChars = out.reduce((sum, s) => sum + s.text.length, 0);
  if (totalChars >= 14000 && out.length > 0 && out.length < 3) {
    const chunked: Array<{ index: number; locator: string; text: string }> = [];
    for (const sec of out) {
      if (sec.text.length <= 7500) {
        chunked.push({ index: chunked.length, locator: sec.locator, text: sec.text });
        continue;
      }
      const step = 6000;
      let pos = 0;
      let part = 1;
      while (pos < sec.text.length) {
        let end = Math.min(sec.text.length, pos + step);
        if (end < sec.text.length) {
          const nl = sec.text.lastIndexOf("\n", end);
          if (nl > pos + 3500) end = nl;
        }
        const piece = sec.text.slice(pos, end).trim();
        if (piece.length >= 120) {
          chunked.push({
            index: chunked.length,
            locator: `${sec.locator} · 第${part}段`,
            text: piece,
          });
          part++;
        }
        pos = end;
      }
    }
    if (chunked.length >= 3) return chunked;
  }

  return out;
}

/**
 * Smart head + tail excerpt used for Stage-2 BM25/Classification (kept backwards compatible).
 * Drops dense reference lists while preserving Appendix sections if present.
 */
export function buildSmartFulltextExcerpt(rawText: string, maxChars = 5000): string {
  const cleaned = rawText.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;

  let body = cleaned;
  const searchStart = Math.floor(cleaned.length * 0.25);
  const refMatch = cleaned
    .slice(searchStart)
    .search(/\n\s*(?:References|Bibliography|参考文献)\s*\n/i);
  if (refMatch !== -1) {
    body = cleaned.slice(0, searchStart + refMatch).trim();
  }

  if (body.length <= maxChars) return body;

  const headChars = Math.floor(maxChars * 0.7);
  const tailChars = maxChars - headChars - 20;
  return `${body.slice(0, headChars).trim()}\n\n[...]\n\n${body.slice(-tailChars).trim()}`;
}

/**
 * Build structured, section-sampled ValueEvidence for Learning Value System v2.
 * - Drops References section itself while PRESERVING post-Reference Appendix sections!
 * - Allocates budget across Problem/Intro (15%), Method/Mechanism (30%), Experiments/Evidence (25%),
 *   Limitations/Failures/Appendix (20%), and other representative content (10%).
 * - Produces verbatim, addressable `segments` (meta_01, abs_01, body_01..body_NN) and exact coverage.
 */
export function buildStructuredValueEvidence(params: {
  title: string;
  itemType: string;
  creators: string[];
  publicationTitle: string;
  date: string;
  url?: string;
  doi?: string;
  abstractNote: string;
  bodySections: Array<{ locator: string; text: string }>;
  issues: ValueEvidenceIssue[];
  bodyBudgetChars?: number;
}): ValueEvidence {
  const {
    title,
    itemType,
    creators,
    publicationTitle,
    date,
    url,
    doi,
    abstractNote,
    bodySections,
    issues: initialIssues,
    bodyBudgetChars = 8400,
  } = params;

  const issues = new Set<ValueEvidenceIssue>(initialIssues);
  const segments: ValueEvidenceSegment[] = [];

  // 1) Metadata segment (for orientation & origin verification only)
  const metaParts: string[] = [];
  if (title.trim()) metaParts.push(`Title: ${title.trim()}`);
  if (itemType.trim()) metaParts.push(`Type: ${itemType.trim()}`);
  if (creators.length > 0) metaParts.push(`Creators: ${creators.slice(0, 8).join(", ")}`);
  if (publicationTitle.trim()) metaParts.push(`Venue/Source: ${publicationTitle.trim()}`);
  if (date.trim()) metaParts.push(`Date: ${date.trim()}`);
  if (doi?.trim()) metaParts.push(`DOI: ${doi.trim()}`);
  if (url?.trim()) metaParts.push(`URL: ${url.trim().slice(0, 180)}`);

  if (metaParts.length > 0) {
    segments.push({
      id: "meta_01",
      kind: "meta",
      locator: "Metadata",
      text: metaParts.join("\n"),
    });
  }

  // 2) Abstract segment
  const cleanAbstract = abstractNote.replace(/\s+/g, " ").trim();
  if (cleanAbstract.length >= 25) {
    segments.push({
      id: "abs_01",
      kind: "abstract",
      locator: "Abstract",
      text: cleanAbstract.slice(0, 2600),
    });
  }

  // 3) Filter out bibliography / references section while KEEPING subsequent Appendices!
  const nonRefSections: Array<{ locator: string; text: string }> = [];
  let inReferences = false;
  for (const sec of bodySections) {
    if (REFERENCES_HEADING_RE.test(sec.locator)) {
      inReferences = true;
      continue;
    }
    if (inReferences && APPENDIX_HEADING_RE.test(sec.locator)) {
      inReferences = false;
    }
    if (inReferences) continue;
    if (sec.text.trim().length >= 30) {
      nonRefSections.push({ locator: sec.locator, text: sec.text.trim() });
    }
  }

  const totalBodyChars = nonRefSections.reduce((sum, s) => sum + s.text.length, 0);

  if (totalBodyChars > 0) {
    // Score sections by priority bucket so key technical sections survive truncation
    type Bucket = "intro" | "method" | "experiment" | "limitation" | "other";
    const classifyBucket = (locator: string, idx: number, total: number): Bucket => {
      if (LIMITATION_HEADING_RE.test(locator) || APPENDIX_HEADING_RE.test(locator)) {
        return "limitation";
      }
      if (EXPERIMENT_HEADING_RE.test(locator)) return "experiment";
      if (METHOD_HEADING_RE.test(locator)) return "method";
      if (idx === 0 || /intro|abstract|background|overview|背景|引言|概要|开头/i.test(locator)) {
        return "intro";
      }
      if (idx === total - 1) return "limitation";
      return "other";
    };

    const bucketCaps: Record<Bucket, number> = {
      intro: Math.round(bodyBudgetChars * 0.16),
      method: Math.round(bodyBudgetChars * 0.30),
      experiment: Math.round(bodyBudgetChars * 0.24),
      limitation: Math.round(bodyBudgetChars * 0.20),
      other: Math.round(bodyBudgetChars * 0.10),
    };

    if (totalBodyChars <= bodyBudgetChars) {
      let bodyIdx = 1;
      for (const sec of nonRefSections) {
        // Split very long single sections into <= 1600 char addressable chunks
        for (let pos = 0; pos < sec.text.length; pos += 1600) {
          const piece = sec.text.slice(pos, pos + 1600).trim();
          if (!piece) continue;
          const partLabel =
            sec.text.length > 1600 ? `${sec.locator} (${Math.floor(pos / 1600) + 1})` : sec.locator;
          segments.push({
            id: `body_${String(bodyIdx++).padStart(2, "0")}`,
            kind: "body",
            locator: partLabel,
            text: piece,
          });
        }
      }
    } else {
      issues.add("truncated");
      const usedPerBucket: Record<Bucket, number> = {
        intro: 0,
        method: 0,
        experiment: 0,
        limitation: 0,
        other: 0,
      };
      const picked: Array<{ locator: string; text: string }> = [];

      // Pass 1: Respect per-bucket budgets in natural document order
      for (let i = 0; i < nonRefSections.length; i++) {
        const sec = nonRefSections[i]!;
        const bucket = classifyBucket(sec.locator, i, nonRefSections.length);
        const remaining = bucketCaps[bucket] - usedPerBucket[bucket];
        if (remaining < 160) continue;
        const slice = sec.text.slice(0, Math.min(sec.text.length, Math.min(remaining, 1600))).trim();
        if (slice.length >= 60) {
          picked.push({ locator: sec.locator, text: slice });
          usedPerBucket[bucket] += slice.length;
        }
      }

      // Pass 2: If total picked < 75% of budget (e.g. blog post without formal headings), fill remaining budget
      let totalPicked = picked.reduce((s, x) => s + x.text.length, 0);
      if (totalPicked < bodyBudgetChars * 0.75) {
        const pickedSet = new Set(picked.map((p) => p.locator + "|" + p.text.slice(0, 40)));
        for (const sec of nonRefSections) {
          const rem = bodyBudgetChars - totalPicked;
          if (rem < 200) break;
          const slice = sec.text.slice(0, Math.min(sec.text.length, Math.min(rem, 1500))).trim();
          const sig = sec.locator + "|" + slice.slice(0, 40);
          if (slice.length >= 60 && !pickedSet.has(sig)) {
            picked.push({ locator: sec.locator, text: slice });
            pickedSet.add(sig);
            totalPicked += slice.length;
          }
        }
      }

      let bodyIdx = 1;
      for (const p of picked) {
        segments.push({
          id: `body_${String(bodyIdx++).padStart(2, "0")}`,
          kind: "body",
          locator: p.locator,
          text: p.text,
        });
      }
    }
  }

  // 4) Determine honest EvidenceCoverage
  const bodySegments = segments.filter((s) => s.kind === "body");
  const pickedBodyChars = bodySegments.reduce((sum, s) => sum + s.text.length, 0);

  let coverage: ValueEvidenceCoverage;
  if (pickedBodyChars >= 900 || (pickedBodyChars >= 450 && !issues.has("truncated"))) {
    coverage = "sufficient";
  } else if (pickedBodyChars >= 180) {
    coverage = "partial";
  } else if (cleanAbstract.length >= 50) {
    coverage = "abstract";
  } else if (title.trim().length > 0) {
    coverage = "metadata";
  } else {
    coverage = "none";
  }

  return {
    coverage,
    issues: Array.from(issues),
    segments,
  };
}

// =============================================================================
// 3. Zotero Attachment Reader (Resilient Multi-Attachment Fallback)
// =============================================================================

interface AttachmentReadOutcome {
  clean: boolean;
  text: string;
  sections: Array<{ locator: string; text: string }>;
  isAbstractOnlyPage: boolean;
  issues: ValueEvidenceIssue[];
  sourceKind: "pdf" | "html" | "text" | "none";
}

async function readAttachmentEvidence(
  attachment: any,
  triggerIndexingIfMissing: boolean,
): Promise<AttachmentReadOutcome> {
  try {
    if (!attachment || !attachment.isAttachment?.()) {
      return { clean: false, text: "", sections: [], isAbstractOnlyPage: false, issues: [], sourceKind: "none" };
    }
    const contentType = String(attachment.attachmentContentType ?? "").toLowerCase();
    const attUrl = String(attachment.getField?.("url", false, true) ?? "").trim();
    const isPdf = contentType.includes("pdf");
    const isHtml = contentType.includes("html");
    const isText = contentType.includes("text/plain") || contentType.includes("markdown");
    if (!isPdf && !isHtml && !isText) {
      return { clean: false, text: "", sections: [], isAbstractOnlyPage: false, issues: [], sourceKind: "none" };
    }

    const tryReadCache = async (): Promise<string> => {
      try {
        // Zotero 10's getItemCacheFile expects the attachment Item object (NOT numeric attachment.id)
        const cacheFile = Zotero.Fulltext.getItemCacheFile(attachment);
        if (cacheFile?.path && (await IOUtils.exists(cacheFile.path))) {
          return await IOUtils.readUTF8(cacheFile.path);
        }
      } catch {
        // Fallback below
      }
      // Fallback: check .zotero-ft-cache alongside the attachment file directory directly
      try {
        const filePath = await attachment.getFilePathAsync?.();
        if (filePath) {
          const siblingCache = PathUtils.join(PathUtils.parent(filePath), ".zotero-ft-cache");
          if (await IOUtils.exists(siblingCache)) {
            return await IOUtils.readUTF8(siblingCache);
          }
        }
      } catch {
        // ignore
      }
      return "";
    };

    if (isPdf) {
      const issues: ValueEvidenceIssue[] = [];
      let raw = await tryReadCache();

      if (!raw && triggerIndexingIfMissing) {
        try {
          const state = await Zotero.Fulltext.getIndexedState(attachment.id);
          if (state === Zotero.Fulltext.INDEX_STATE_UNINDEXED) {
            await Promise.race([
              Zotero.Fulltext.indexItems([attachment.id]),
              new Promise((resolve) => setTimeout(resolve, 6000)),
            ]);
            raw = await tryReadCache();
          }
        } catch {
          // Fallback to PDFWorker below
        }

        // Direct Zotero 10 PDFWorker fallback when .zotero-ft-cache is still absent
        if (!raw && typeof Zotero.PDFWorker?.getFullText === "function") {
          try {
            const pdfRes = await Promise.race([
              Zotero.PDFWorker.getFullText(attachment.id, 45, true),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
            ]);
            if (typeof pdfRes === "string") {
              raw = pdfRes;
            } else if (pdfRes && typeof pdfRes.text === "string") {
              raw = pdfRes.text;
            }
          } catch {
            // ignore
          }
        }
        if (!raw) issues.push("pending_index");
      } else if (!raw) {
        issues.push("pending_index");
      }

      if (!raw) {
        return {
          clean: false,
          text: "",
          sections: [],
          isAbstractOnlyPage: false,
          issues,
          sourceKind: "pdf",
        };
      }

      const checked = inspectTextContamination(raw);
      return {
        clean: checked.clean,
        text: checked.text,
        sections: checked.clean ? splitPlainTextIntoSections(checked.text) : [],
        isAbstractOnlyPage: false,
        issues: Array.from(new Set([...issues, ...checked.issues])),
        sourceKind: "pdf",
      };
    }

    if (isHtml) {
      // Read local HTML file directly with DOM-aware cleaning FIRST (avoids stale/dirty .zotero-ft-cache!)
      let htmlCandidate: AttachmentReadOutcome | null = null;
      try {
        const filePath = await attachment.getFilePathAsync();
        if (filePath && (await IOUtils.exists(filePath))) {
          const rawHtml = await IOUtils.readUTF8(filePath);
          const parsed = extractCleanHtmlDocument(rawHtml, attUrl);
          if (parsed.isAbstractOnlyPage) {
            return {
              clean: false,
              text: parsed.text,
              sections: [],
              isAbstractOnlyPage: true,
              issues: parsed.issues,
              sourceKind: "html",
            };
          }
          if (parsed.text && parsed.sections.length > 0) {
            htmlCandidate = {
              clean: true,
              text: parsed.text,
              sections: parsed.sections,
              isAbstractOnlyPage: false,
              issues: parsed.issues,
              sourceKind: "html",
            };
            // Rich clean HTML extracted directly — return immediately
            if (parsed.text.length >= 1200) {
              return htmlCandidate;
            }
          }
        }
      } catch {
        // Fallback to cache below
      }

      // Fallback to sibling .zotero-ft-cache when SingleFile/client-rendered HTML yields < 1200 clean chars
      const cachedText = await tryReadCache();
      if (cachedText) {
        const checked = inspectTextContamination(cachedText);
        if (checked.clean && checked.text.length > (htmlCandidate?.text.length ?? 0)) {
          return {
            clean: true,
            text: checked.text,
            sections: splitPlainTextIntoSections(checked.text),
            isAbstractOnlyPage: false,
            issues: checked.issues,
            sourceKind: "html",
          };
        }
      }
      if (htmlCandidate) return htmlCandidate;
      return {
        clean: false,
        text: "",
        sections: [],
        isAbstractOnlyPage: false,
        issues: ["unreadable"],
        sourceKind: "html",
      };
    }

    // Plain text / Markdown
    try {
      const filePath = await attachment.getFilePathAsync();
      if (filePath && (await IOUtils.exists(filePath))) {
        const raw = await IOUtils.readUTF8(filePath);
        const checked = inspectTextContamination(raw);
        return {
          clean: checked.clean,
          text: checked.text,
          sections: checked.clean ? splitPlainTextIntoSections(checked.text) : [],
          isAbstractOnlyPage: false,
          issues: checked.issues,
          sourceKind: "text",
        };
      }
    } catch {
      // ignore
    }

    return {
      clean: false,
      text: "",
      sections: [],
      isAbstractOnlyPage: false,
      issues: ["unreadable"],
      sourceKind: "text",
    };
  } catch {
    return {
      clean: false,
      text: "",
      sections: [],
      isAbstractOnlyPage: false,
      issues: ["unreadable"],
      sourceKind: "none",
    };
  }
}

export async function extractItemDocument(
  zoteroItem: any,
  collectionIdToKey: Map<number, string>,
  options: {
    includeFulltext?: boolean;
    includeNotes?: boolean;
    triggerIndexingIfMissing?: boolean;
    fulltextMaxChars?: number;
  } = {},
): Promise<ItemDocument> {
  const {
    includeFulltext = true,
    includeNotes = true,
    triggerIndexingIfMissing = false,
    fulltextMaxChars = 5000,
  } = options;

  const creators: string[] = [];
  try {
    const rawCreators = zoteroItem.getCreators?.() ?? [];
    for (const c of rawCreators) {
      const name = [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.name || "";
      if (name) creators.push(name);
    }
  } catch {
    // ignore
  }

  const tags: string[] = [];
  try {
    const rawTags = zoteroItem.getTags?.() ?? [];
    for (const t of rawTags) {
      if (t?.tag) tags.push(String(t.tag));
    }
  } catch {
    // ignore
  }

  const collectionKeys: string[] = [];
  try {
    const colIDs: number[] = zoteroItem.getCollections?.() ?? [];
    for (const cid of colIDs) {
      const key = collectionIdToKey.get(cid);
      if (key) collectionKeys.push(key);
    }
  } catch {
    // ignore
  }

  const getField = (name: string): string => {
    try {
      return String(zoteroItem.getField(name, false, true) ?? "").trim();
    } catch {
      return "";
    }
  };

  const title = getField("title");
  let abstractNote = getField("abstractNote");
  const publicationTitle =
    getField("publicationTitle") || getField("websiteTitle") || getField("blogTitle");
  const date = getField("date");
  const doi = getField("DOI") || undefined;
  const url = getField("url") || undefined;

  let notesExcerpt = "";
  if (includeNotes) {
    try {
      const noteIDs: number[] = zoteroItem.getNotes?.() ?? [];
      if (noteIDs.length > 0) {
        const noteItems = await Zotero.Items.getAsync(noteIDs.slice(0, 3));
        const parts: string[] = [];
        for (const n of noteItems) {
          const cleaned = stripHtml(String(n.getNote?.() ?? ""));
          if (cleaned) parts.push(cleaned);
        }
        notesExcerpt = parts.join("\n").slice(0, 800);
      }
    } catch {
      // ignore
    }
  }

  let fulltextExcerpt = "";
  let bestSections: Array<{ locator: string; text: string }> = [];
  const collectedIssues = new Set<ValueEvidenceIssue>();

  if (includeFulltext) {
    try {
      const attIDs: number[] = zoteroItem.getAttachments?.() ?? [];
      if (attIDs.length === 0) {
        collectedIssues.add("no_attachment");
      } else {
        const atts = await Zotero.Items.getAsync(attIDs.slice(0, 12));
        // Prefer PDF first, then HTML/text, skipping Linked URLs that have no local readable file
        const readableAtts = atts
          .filter((a: any) => a && a.isAttachment?.() && !a.deleted)
          .sort((a: any, b: any) => {
            const rank = (x: any): number => {
              const ct = String(x.attachmentContentType ?? "").toLowerCase();
              if (ct.includes("pdf")) return 0;
              if (ct.includes("html")) return 1;
              if (ct.includes("text/plain") || ct.includes("markdown")) return 2;
              return 3;
            };
            return rank(a) - rank(b);
          });

        let bestCleanText = "";
        for (const att of readableAtts) {
          const outcome = await readAttachmentEvidence(att, triggerIndexingIfMissing);
          for (const iss of outcome.issues) collectedIssues.add(iss);

          // If an arXiv /abs/ page provided an abstract and the item metadata lacked one, enrich abstract only
          if (outcome.isAbstractOnlyPage && outcome.text && abstractNote.length < 40) {
            abstractNote = outcome.text;
            continue;
          }

          // Never stop on contaminated/short noise; pick the cleanest, richest body attachment
          if (outcome.clean && outcome.text.length > bestCleanText.length) {
            bestCleanText = outcome.text;
            bestSections = outcome.sections;
            // Once we have a clean, rich PDF body (>=2500 chars), stop early for speed
            if (outcome.sourceKind === "pdf" && outcome.text.length >= 2500) {
              break;
            }
          }
        }

        if (bestCleanText) {
          fulltextExcerpt = buildSmartFulltextExcerpt(bestCleanText, fulltextMaxChars);
        }
      }
    } catch {
      collectedIssues.add("unreadable");
    }
  } else {
    collectedIssues.add("disabled");
  }

  const fullSections = filterNonReferenceSections(bestSections);
  const evidence = buildStructuredValueEvidence({
    title,
    itemType: String(zoteroItem.itemType ?? "document"),
    creators,
    publicationTitle,
    date,
    url,
    doi,
    abstractNote,
    bodySections: bestSections,
    issues: Array.from(collectedIssues),
    bodyBudgetChars: Math.max(fulltextMaxChars, 8400),
  });

  return {
    id: Number(zoteroItem.id),
    key: String(zoteroItem.key),
    libraryID: Number(zoteroItem.libraryID),
    itemType: String(zoteroItem.itemType ?? "document"),
    title,
    abstractNote,
    tags,
    creators,
    publicationTitle,
    date,
    doi,
    url,
    notesExcerpt,
    fulltextExcerpt,
    collectionKeys,
    dateModified: String(zoteroItem.dateModified ?? ""),
    evidence,
    fullSections,
  };
}
