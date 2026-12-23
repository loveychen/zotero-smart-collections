import type { DisambiguationRule, TaxonomyRuleSet } from "./types.ts";

function cleanCell(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .replace(/\s+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractKeysFromText(text: string): string[] {
  const keys = new Set<string>();
  // Zotero keys are 8-character uppercase alphanumeric strings, typically in (`KEY`) or [`KEY`]
  const regex = /(?:`|\(|\[)\s*([A-Z0-9]{8})\s*(?:`|\)|\])/g;
  for (const match of text.matchAll(regex)) {
    const key = match[1];
    if (key && /[A-Z]/.test(key) && /[0-9]/.test(key)) {
      keys.add(key);
    }
  }
  return Array.from(keys);
}

function extractKebabNamesFromText(text: string): string[] {
  const names = new Set<string>();
  const regex = /`([a-z0-9]+(?:-[a-z0-9]+)+)`/g;
  for (const match of text.matchAll(regex)) {
    if (match[1]) {
      names.add(match[1].toLowerCase());
    }
  }
  return Array.from(names);
}

/**
 * Parse a user-supplied taxonomy Markdown file (such as collection-taxonomy.md)
 * into structured per-collection descriptions and disambiguation rules.
 * Designed to work gracefully on both formal tables and simple bullet lists.
 */
export function parseTaxonomyMarkdown(
  markdown: string,
  sourceLabel = "inline",
): TaxonomyRuleSet {
  const descriptionsByKey: Record<string, string> = {};
  const descriptionsByName: Record<string, string> = {};
  const disambiguationRules: DisambiguationRule[] = [];
  const globalNotes: string[] = [];

  if (!markdown || !markdown.trim()) {
    return {
      sourceLabel,
      frameworkDesignLogic: "",
      descriptionsByKey,
      descriptionsByName,
      disambiguationRules,
      globalNotes,
    };
  }

  const lines = markdown.split(/\r?\n/);

  // 0) Extract Framework Design Logic section (e.g. "## 一、...核心架构不变量" or "## Framework / Principles")
  const frameworkLines: string[] = [];
  let inFrameworkSection = false;
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (
        /不变量|架构|原则|框架|设计逻辑|invariants|framework|principles|guidelines/i.test(
          line,
        ) &&
        !/易混淆|边界判定|全表|SOP|巡检/i.test(line)
      ) {
        inFrameworkSection = true;
        continue;
      } else if (inFrameworkSection) {
        break;
      }
    }
    if (inFrameworkSection) {
      if (line.trim() === "---") continue;
      frameworkLines.push(line);
    }
  }
  const frameworkDesignLogic = frameworkLines.join("\n").trim();

  // 1) Extract collection descriptions from bullets / lines:
  // Pattern A: - `agent-memory` (`ABCD1234`) — description...
  // Pattern B: - `agent-memory` (`ABCD1234`): description...
  // Pattern C: - `agent-memory` — description...
  const patternWithKey =
    /^\s*[-*]\s+`?([a-z0-9][a-z0-9-_ ]*[a-z0-9])`?\s*[\(\[]`?([A-Z0-9]{8})`?[\)\]]\s*(?:—|–|-|:|：)\s*(.+)$/;
  const patternNameOnly =
    /^\s*[-*]\s+`([a-z0-9]+(?:-[a-z0-9]+)+)`\s*(?:—|–|:|：)\s*(.+)$/;

  for (const line of lines) {
    const mKey = line.match(patternWithKey);
    if (mKey) {
      const name = mKey[1]!.trim().toLowerCase();
      const key = mKey[2]!.trim();
      const desc = cleanCell(mKey[3]!);
      if (desc.length >= 3) {
        descriptionsByKey[key] = desc;
        descriptionsByName[name] = desc;
      }
      continue;
    }

    const mName = line.match(patternNameOnly);
    if (mName) {
      const name = mName[1]!.trim().toLowerCase();
      const desc = cleanCell(mName[2]!);
      if (desc.length >= 3 && !descriptionsByName[name]) {
        descriptionsByName[name] = desc;
      }
    }
  }

  // 2) Extract Markdown 3-column disambiguation tables (Combination | Ask First | Criteria)
  let ruleCounter = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) continue;
    // Skip header / separator rows
    if (/^\|\s*:?-{2,}/.test(trimmed)) continue;

    const cells = trimmed
      .slice(1, -1)
      .split("|")
      .map((c) => c.trim());
    if (cells.length < 3) continue;

    const rawCol0 = cells[0]!;
    const rawCol1 = cells[1]!;
    const rawCol2 = cells[2]!;

    // Skip table header line
    if (
      /易混淆|组合|confusion|combination/i.test(rawCol0) &&
      /首问|ask first|question/i.test(rawCol1)
    ) {
      continue;
    }

    const combined = `${rawCol0} ${rawCol1} ${rawCol2}`;
    const mentionedKeys = extractKeysFromText(combined);
    const mentionedNames = extractKebabNamesFromText(combined);

    if (mentionedKeys.length >= 1 || mentionedNames.length >= 2) {
      ruleCounter++;
      const titleLine = cleanCell(rawCol0).split("\n")[0] ?? `Rule ${ruleCounter}`;
      disambiguationRules.push({
        id: `rule-${ruleCounter}`,
        title: titleLine,
        askFirst: cleanCell(rawCol1),
        criteria: cleanCell(rawCol2),
        mentionedKeys,
        mentionedNames,
      });
    }
  }

  // 3) Extract key invariant highlights (short summary lines if present)
  for (const line of lines) {
    if (/^\s*-\s+\*\*(?:主归属|副归属|硬上限|非叶容器|职责正交)/.test(line)) {
      globalNotes.push(cleanCell(line.replace(/^\s*-\s+/, "")));
    }
  }

  return {
    sourceLabel,
    frameworkDesignLogic,
    descriptionsByKey,
    descriptionsByName,
    disambiguationRules,
    globalNotes: globalNotes.slice(0, 6),
  };
}

/**
 * Look up a collection's taxonomy description by key first, then normalized name.
 */
export function getTaxonomyDescription(
  rules: TaxonomyRuleSet | null | undefined,
  collectionKey: string,
  collectionName: string,
): string | undefined {
  if (!rules) return undefined;
  return (
    rules.descriptionsByKey[collectionKey] ??
    rules.descriptionsByName[collectionName.trim().toLowerCase()]
  );
}

/**
 * Select only disambiguation rules relevant to the current BM25 candidate set,
 * keeping LLM prompt compact and laser-focused.
 */
export function selectRelevantDisambiguationRules(
  rules: TaxonomyRuleSet | null | undefined,
  candidateKeys: string[],
  candidateNames: string[],
  maxRules = 4,
): DisambiguationRule[] {
  if (!rules || rules.disambiguationRules.length === 0) return [];

  const keySet = new Set(candidateKeys);
  const top3KeySet = new Set(candidateKeys.slice(0, 3));
  const nameSet = new Set(candidateNames.map((n) => n.toLowerCase()));
  const top3NameSet = new Set(candidateNames.slice(0, 3).map((n) => n.toLowerCase()));

  const scored: Array<{ rule: DisambiguationRule; score: number }> = [];

  for (const rule of rules.disambiguationRules) {
    let hits = 0;
    let top3Hits = 0;

    for (const k of rule.mentionedKeys) {
      if (keySet.has(k)) hits++;
      if (top3KeySet.has(k)) top3Hits++;
    }
    if (hits === 0) {
      for (const n of rule.mentionedNames) {
        if (nameSet.has(n)) hits++;
        if (top3NameSet.has(n)) top3Hits++;
      }
    }

    // Trigger when >= 2 candidates appear in the rule, or when a top-3 candidate hits a rule (e.g., eval-vs-domain rule)
    if (hits >= 2 || (hits >= 1 && top3Hits >= 1 && rule.mentionedKeys.length <= 2)) {
      scored.push({ rule, score: hits * 10 + top3Hits * 5 });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxRules).map((s) => s.rule);
}
