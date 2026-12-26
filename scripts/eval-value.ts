/**
 * Offline Learning Value v2 Calibration & A/B Benchmark Script
 *
 * Compares:
 *   (A) Single-pass static section sampling (requestStandaloneValueAuditV2)
 *   (B) Long-document segmented Map + Bounded Read-Only Agent Loop + Reduce (runLongDocSegmentedAgentAudit)
 *
 * Usage:
 *   pnpm eval:value -- --keys Q2936AF5,37ZXJQ7T
 *   pnpm eval:value -- --dataset /path/to/golden-value-set.json
 *
 * Reads Zotero SQLite via a temporary read-only copy and loads LLM settings from
 * env vars (LLM_BASE_URL, LLM_API_KEY, LLM_MODEL) or local Zotero profile prefs.js (read-only, never logged).
 */

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { requestStandaloneValueAuditV2 } from "../src/core/llm-client.ts";
import {
  runLongDocSegmentedAgentAudit,
  shouldUseLongDocPipeline,
} from "../src/core/long-doc-agent.ts";
import { createDefaultValueRubric } from "../src/core/prompt-manager.ts";
import {
  DEFAULT_CONFIG,
  type HttpRequestOptions,
  type HttpResponse,
  type PluginConfig,
} from "../src/core/types.ts";
import type { ValueTierV2 } from "../src/core/value-v2.ts";
import {
  buildStructuredValueEvidence,
  extractCleanHtmlDocument,
  filterNonReferenceSections,
  inspectTextContamination,
  splitPlainTextIntoSections,
} from "../src/zotero/extractor.ts";

interface GoldenEntry {
  itemKey: string;
  expectedTier?: ValueTierV2;
  note?: string;
}

interface LoadedZoteroItem {
  key: string;
  title: string;
  itemType: string;
  abstractNote: string;
  date: string;
  url: string;
  doi: string;
  fullText: string;
  sourceKind: "pdf" | "html" | "none";
}

async function nodeHttpRequester(options: HttpRequestOptions): Promise<HttpResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const res = await fetch(options.url, {
      method: options.method,
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
    });
    const text = await res.text();
    return { status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

function loadLocalZoteroLLMConfig(): PluginConfig {
  const cfg: PluginConfig = { ...DEFAULT_CONFIG };

  // Try reading local Zotero profile prefs.js (read-only) as fallback when env vars are unset
  const profilesRoot = join(homedir(), "Library/Application Support/Zotero/Profiles");
  if (existsSync(profilesRoot)) {
    const dirs = readdirSync(profilesRoot).filter((d) => d.endsWith(".default"));
    for (const d of dirs) {
      const prefsPath = join(profilesRoot, d, "prefs.js");
      if (!existsSync(prefsPath)) continue;
      const raw = readFileSync(prefsPath, "utf-8");
      const getStr = (key: string): string | undefined => {
        const re = new RegExp(
          `user_pref\\("extensions\\.zotero\\.smart-collections\\.${key}",\\s*"([^"]*)"\\);`,
        );
        return raw.match(re)?.[1];
      };
      const baseUrl = getStr("llmBaseUrl");
      const apiKey = getStr("llmApiKey");
      const model = getStr("llmModel");
      if (baseUrl) cfg.llmBaseUrl = baseUrl;
      if (apiKey) cfg.llmApiKey = apiKey;
      if (model) cfg.llmModel = model;
      break;
    }
  }

  if (process.env.LLM_BASE_URL) cfg.llmBaseUrl = process.env.LLM_BASE_URL;
  if (process.env.LLM_API_KEY) cfg.llmApiKey = process.env.LLM_API_KEY;
  if (process.env.LLM_MODEL) cfg.llmModel = process.env.LLM_MODEL;
  cfg.llmTimeoutMs = 60000;
  return cfg;
}

function loadItemsFromZotero(keys: string[]): Map<string, LoadedZoteroItem> {
  const zoteroDir = join(homedir(), "Zotero");
  const sqliteSrc = join(zoteroDir, "zotero.sqlite");
  if (!existsSync(sqliteSrc)) {
    throw new Error(`Zotero SQLite not found at ${sqliteSrc}`);
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "sc-eval-val-"));
  const sqliteCopy = join(tmpDir, "zotero.sqlite");
  copyFileSync(sqliteSrc, sqliteCopy);

  try {
    const pyScript = `
import json, sqlite3, sys, pathlib

db_path = sys.argv[1]
storage_root = pathlib.Path(sys.argv[2])
keys = json.loads(sys.argv[3])

conn = sqlite3.connect(db_path)
out = {}
for k in keys:
    row = conn.execute("""
      SELECT i.itemID, it.typeName
      FROM items i JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
      WHERE i.key = ?
    """, (k,)).fetchone()
    if not row:
        continue
    iid, itype = row
    fields = dict(conn.execute("""
      SELECT f.fieldName, idv.value
      FROM itemData id
      JOIN fields f ON id.fieldID = f.fieldID
      JOIN itemDataValues idv ON id.valueID = idv.valueID
      WHERE id.itemID = ?
    """, (iid,)).fetchall())

    atts = conn.execute("""
      SELECT i.key, ia.contentType, ia.path
      FROM itemAttachments ia JOIN items i ON ia.itemID = i.itemID
      WHERE ia.parentItemID = ?
    """, (iid,)).fetchall()

    best_text = ""
    source_kind = "none"
    # Prefer PDF .zotero-ft-cache first, then local HTML
    atts.sort(key=lambda x: 0 if "pdf" in (x[1] or "").lower() else (1 if "html" in (x[1] or "").lower() else 2))
    for akey, ct, apath in atts:
        ct_l = (ct or "").lower()
        sdir = storage_root / akey
        if not sdir.exists():
            continue
        if "pdf" in ct_l:
            ft = sdir / ".zotero-ft-cache"
            if ft.exists():
                txt = ft.read_text(encoding="utf-8", errors="replace")
                if len(txt) > len(best_text):
                    best_text = txt
                    source_kind = "pdf"
                    if len(txt) >= 2500:
                        break
        elif "html" in ct_l and not best_text:
            for f in sdir.iterdir():
                if f.suffix.lower() in (".html", ".htm"):
                    best_text = f.read_text(encoding="utf-8", errors="replace")
                    source_kind = "html"
                    break

    out[k] = {
        "key": k,
        "title": fields.get("title", ""),
        "itemType": itype,
        "abstractNote": fields.get("abstractNote", ""),
        "date": fields.get("date", ""),
        "url": fields.get("url", ""),
        "doi": fields.get("DOI", ""),
        "fullText": best_text,
        "sourceKind": source_kind,
    }
conn.close()
print(json.dumps(out, ensure_ascii=False))
`;
    const rawJson = execFileSync(
      "python3",
      ["-c", pyScript, sqliteCopy, join(zoteroDir, "storage"), JSON.stringify(keys)],
      { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 },
    );
    const parsed = JSON.parse(rawJson) as Record<string, LoadedZoteroItem>;
    return new Map(Object.entries(parsed));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function tierRank(t: ValueTierV2): number {
  return { C: 0, B: 1, A: 2, S: 3 }[t];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let entries: GoldenEntry[] = [];
  let mode: "both" | "agent" | "single" = "both";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--keys" && args[i + 1]) {
      entries = args[i + 1]!
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean)
        .map((itemKey) => ({ itemKey }));
      i++;
    } else if (args[i] === "--dataset" && args[i + 1]) {
      const raw = readFileSync(args[i + 1]!, "utf-8");
      entries = JSON.parse(raw) as GoldenEntry[];
      i++;
    } else if (args[i] === "--mode" && args[i + 1]) {
      const m = args[i + 1]!;
      if (m === "both" || m === "agent" || m === "single") mode = m;
      i++;
    }
  }

  if (entries.length === 0) {
    console.error("Usage: pnpm eval:value -- --keys KEY1,KEY2 [--mode both|agent|single]");
    console.error("   or: pnpm eval:value -- --dataset golden.json [--mode both|agent|single]");
    process.exit(1);
  }

  const config = loadLocalZoteroLLMConfig();
  if (!config.llmBaseUrl || !config.llmModel) {
    throw new Error("LLM Base URL / Model not found in env or Zotero prefs.js");
  }
  console.log(`Model: ${config.llmModel} | Endpoint: ${config.llmBaseUrl} | Mode: ${mode}`);

  const loaded = loadItemsFromZotero(entries.map((e) => e.itemKey));
  const rubric = createDefaultValueRubric();
  const customGuidance = {
    highSignals: rubric.highValueSignals,
    lowSignals: rubric.lowValueSignals,
  };

  let evaluatedWithGold = 0;
  let exactMatches = 0;
  let adjacentMatches = 0;
  let highValueMisses = 0;
  let highValueTotal = 0;
  let noiseLeaks = 0;
  let noiseTotal = 0;

  for (const entry of entries) {
    const item = loaded.get(entry.itemKey);
    if (!item) {
      console.log(`\n[${entry.itemKey}] NOT FOUND in local Zotero DB`);
      continue;
    }

    let rawSections: Array<{ locator: string; text: string }> = [];
    const issues: Array<"css" | "encoding" | "chrome"> = [];
    if (item.sourceKind === "html") {
      const parsed = extractCleanHtmlDocument(item.fullText, item.url);
      rawSections = parsed.sections;
    } else if (item.sourceKind === "pdf") {
      const checked = inspectTextContamination(item.fullText);
      rawSections = checked.clean ? splitPlainTextIntoSections(checked.text) : [];
    }

    const fullSections = filterNonReferenceSections(rawSections);
    const totalChars = fullSections.reduce((s, x) => s + x.text.length, 0);
    const baseEvidence = buildStructuredValueEvidence({
      title: item.title,
      itemType: item.itemType,
      creators: [],
      publicationTitle: "",
      date: item.date,
      url: item.url,
      doi: item.doi,
      abstractNote: item.abstractNote,
      bodySections: rawSections,
      issues,
      bodyBudgetChars: 8400,
    });

    console.log("\n" + "=".repeat(82));
    console.log(
      `[${item.key}] ${item.title}\n  Source: ${item.sourceKind} | Clean sections: ${fullSections.length} | Clean chars: ${totalChars.toLocaleString()} | Expected: ${entry.expectedTier ?? "(unlabeled)"}`,
    );
    console.log(
      `  Top headings: ${fullSections
        .slice(0, 8)
        .map((s) => s.locator)
        .join(" | ")}`,
    );

    if (mode === "both" || mode === "single") {
      const t0 = Date.now();
      try {
        const sRes = await requestStandaloneValueAuditV2({
          requester: nodeHttpRequester,
          config,
          target: { title: item.title, itemType: item.itemType, evidence: baseEvidence },
          customGuidance,
        });
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        const m = sRes.audit?.marks;
        const mStr = m
          ? `G=${m.gain?.level ?? "-"} M=${m.mechanism?.level ?? "-"} W=${m.warrant?.level ?? "-"} T=${m.transfer?.level ?? "-"} D=${m.density?.level ?? "-"}`
          : "no-marks";
        console.log(
          `  [Single-Pass]  ${
            sRes.result.state === "rated"
              ? `${sRes.result.tier} (${sRes.result.score}/100, raw=${sRes.result.raw})`
              : `PENDING (${sRes.result.reason})`
          } | ${mStr} | ${sec}s`,
        );
        if (sRes.audit?.lesson) {
          console.log(`                 Lesson: ${sRes.audit.lesson.text}`);
        }
      } catch (err) {
        console.log(`  [Single-Pass]  ERROR: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (mode === "both" || mode === "agent") {
      const t0 = Date.now();
      try {
        const canLong = shouldUseLongDocPipeline(fullSections);
        const aRes = canLong
          ? await runLongDocSegmentedAgentAudit({
              requester: nodeHttpRequester,
              config,
              title: item.title,
              itemType: item.itemType,
              baseEvidence,
              fullSections,
              customGuidance,
              maxChunks: 4,
              maxAgentSteps: 2,
            })
          : {
              ...(await requestStandaloneValueAuditV2({
                requester: nodeHttpRequester,
                config,
                target: { title: item.title, itemType: item.itemType, evidence: baseEvidence },
                customGuidance,
              })),
              trace: ["短中文档直走单次 v2 深评"],
            };

        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        const m = aRes.audit?.marks;
        const mStr = m
          ? `G=${m.gain?.level ?? "-"} M=${m.mechanism?.level ?? "-"} W=${m.warrant?.level ?? "-"} T=${m.transfer?.level ?? "-"} D=${m.density?.level ?? "-"}`
          : "no-marks";
        console.log(
          `  [Map+Agent]    ${
            aRes.result.state === "rated"
              ? `${aRes.result.tier} (${aRes.result.score}/100, raw=${aRes.result.raw}${
                  aRes.result.caps.length ? `, caps=${aRes.result.caps.join(",")}` : ""
                })`
              : `PENDING (${aRes.result.reason})`
          } | ${mStr} | ${sec}s`,
        );
        if (aRes.audit?.lesson) {
          console.log(`                 Lesson: ${aRes.audit.lesson.text}`);
        }
        if (aRes.audit?.limitation) {
          console.log(`                 Limit : ${aRes.audit.limitation.text}`);
        }
        console.log(`                 Trace : ${aRes.trace.join(" → ")}`);

        if (entry.expectedTier && aRes.result.state === "rated") {
          evaluatedWithGold++;
          const pred = aRes.result.tier;
          const exp = entry.expectedTier;
          if (pred === exp) exactMatches++;
          if (Math.abs(tierRank(pred) - tierRank(exp)) <= 1) adjacentMatches++;
          if (exp === "S" || exp === "A") {
            highValueTotal++;
            if (pred === "B" || pred === "C") highValueMisses++;
          }
          if (exp === "C") {
            noiseTotal++;
            if (pred === "S" || pred === "A") noiseLeaks++;
          }
        }
      } catch (err) {
        console.log(`  [Map+Agent]    ERROR: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (evaluatedWithGold > 0) {
    console.log("\n" + "=".repeat(82));
    console.log(`Calibration Summary (${evaluatedWithGold} labeled items):`);
    console.log(`  Exact Tier Match    : ${exactMatches}/${evaluatedWithGold}`);
    console.log(`  Adjacent (±1) Match : ${adjacentMatches}/${evaluatedWithGold}`);
    if (highValueTotal > 0) {
      console.log(`  High-Value Miss Rate: ${highValueMisses}/${highValueTotal} (target <10%)`);
    }
    if (noiseTotal > 0) {
      console.log(`  Noise Leak Rate     : ${noiseLeaks}/${noiseTotal} (target 0%)`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
