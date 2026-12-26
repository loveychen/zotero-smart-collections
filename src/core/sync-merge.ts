import {
  DEFAULT_FRAMEWORK_DESIGN_LOGIC,
  DEFAULT_SYSTEM_PROMPT_TEMPLATE,
  DEFAULT_VALUE_RUBRIC,
  isCollectionSpecPopulated,
  normalizePromptProfile,
  normalizeValueRubric,
} from "./prompt-manager.ts";
import type { CollectionSpec, PromptProfile } from "./types.ts";

export const SYNC_NOTE_TAG = "_smart-collections-sync";
export const SYNC_NOTE_MARKER = "data-sc-sync=\"v1\"";

export interface SyncEnvelope {
  format: "zotero-smart-collections-sync";
  version: 1;
  syncedAt: string;
  profile: PromptProfile;
  /** Non-sensitive behavioral prefs synced across machines (NEVER includes llmApiKey!) */
  sharedSettings?: {
    leafOnly?: boolean;
    maxCollections?: number;
    autoFileThreshold?: number;
    autoFileTag?: string;
    removeNonLeafOnAutoFile?: boolean;
    allowFullDirectoryFallback?: boolean;
  };
}

export interface MergeResult {
  merged: PromptProfile;
  changedLocal: boolean;
  changedRemote: boolean;
  localWins: number;
  remoteWins: number;
}

function isProfileEffectivelyEmpty(p: PromptProfile): boolean {
  const populatedSpecs = Object.values(p.collectionSpecs).filter(isCollectionSpecPopulated);
  const defaultFramework =
    !p.frameworkDesignLogic.trim() ||
    p.frameworkDesignLogic.trim() === DEFAULT_FRAMEWORK_DESIGN_LOGIC.trim();
  const defaultTpl =
    !p.systemPromptTemplate.trim() ||
    p.systemPromptTemplate.trim() === DEFAULT_SYSTEM_PROMPT_TEMPLATE.trim();
  const rubric = normalizeValueRubric(p.valueRubric);
  const defaultRubric =
    !rubric.updatedAt &&
    JSON.stringify({
      enabled: rubric.enabled,
      highValueSignals: rubric.highValueSignals,
      lowValueSignals: rubric.lowValueSignals,
      tierGuidelines: rubric.tierGuidelines,
    }) === JSON.stringify(DEFAULT_VALUE_RUBRIC);
  return (
    populatedSpecs.length === 0 &&
    p.disambiguationRules.length === 0 &&
    defaultFramework &&
    defaultTpl &&
    defaultRubric
  );
}

function specPriorityRank(spec: CollectionSpec): number {
  if (!isCollectionSpecPopulated(spec)) return 0;
  if (spec.status === "verified") return 2;
  return 1;
}

function specsEqual(a: CollectionSpec, b: CollectionSpec): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Per-Collection Last-Write-Wins (LWW) merge so concurrent edits on different
 * collections across Machine A and Machine B never overwrite each other.
 * Also protects against a freshly installed empty machine overwriting a populated cloud profile.
 */
export function mergePromptProfiles(
  rawLocal: PromptProfile,
  rawRemote: PromptProfile,
): MergeResult {
  const local = normalizePromptProfile(rawLocal);
  const remote = normalizePromptProfile(rawRemote);

  const localEmpty = isProfileEffectivelyEmpty(local);
  const remoteEmpty = isProfileEffectivelyEmpty(remote);

  // Fresh-machine hydration: empty local must always adopt populated remote
  if (localEmpty && !remoteEmpty) {
    return {
      merged: remote,
      changedLocal: true,
      changedRemote: false,
      localWins: 0,
      remoteWins: Object.keys(remote.collectionSpecs).length,
    };
  }
  if (!localEmpty && remoteEmpty) {
    return {
      merged: local,
      changedLocal: false,
      changedRemote: true,
      localWins: Object.keys(local.collectionSpecs).length,
      remoteWins: 0,
    };
  }

  const mergedSpecs: Record<string, CollectionSpec> = {};
  const allKeys = new Set([
    ...Object.keys(local.collectionSpecs),
    ...Object.keys(remote.collectionSpecs),
  ]);

  let localWins = 0;
  let remoteWins = 0;
  let changedLocal = false;
  let changedRemote = false;

  for (const key of allKeys) {
    const l = local.collectionSpecs[key];
    const r = remote.collectionSpecs[key];

    if (l && !r) {
      mergedSpecs[key] = l;
      localWins++;
      changedRemote = true;
      continue;
    }
    if (!l && r) {
      mergedSpecs[key] = r;
      remoteWins++;
      changedLocal = true;
      continue;
    }
    if (!l || !r) continue;

    if (specsEqual(l, r)) {
      mergedSpecs[key] = l;
      continue;
    }

    const lTime = l.updatedAt || local.updatedAt || "";
    const rTime = r.updatedAt || remote.updatedAt || "";

    if (lTime > rTime) {
      mergedSpecs[key] = l;
      localWins++;
      changedRemote = true;
    } else if (rTime > lTime) {
      mergedSpecs[key] = r;
      remoteWins++;
      changedLocal = true;
    } else {
      // Same timestamp tie-breaker: prefer verified > ai-draft > empty
      if (specPriorityRank(r) > specPriorityRank(l)) {
        mergedSpecs[key] = r;
        remoteWins++;
        changedLocal = true;
      } else {
        mergedSpecs[key] = l;
        localWins++;
        changedRemote = true;
      }
    }
  }

  const remoteIsNewerOverall = (remote.updatedAt || "") > (local.updatedAt || "");
  const chooseGlobal = <T>(lVal: T, rVal: T, lHas: boolean, rHas: boolean): T => {
    if (lHas && !rHas) {
      changedRemote = true;
      return lVal;
    }
    if (!lHas && rHas) {
      changedLocal = true;
      return rVal;
    }
    if (JSON.stringify(lVal) === JSON.stringify(rVal)) return lVal;
    if (remoteIsNewerOverall) {
      changedLocal = true;
      return rVal;
    }
    changedRemote = true;
    return lVal;
  };

  const frameworkDesignLogic = chooseGlobal(
    local.frameworkDesignLogic,
    remote.frameworkDesignLogic,
    Boolean(local.frameworkDesignLogic.trim()),
    Boolean(remote.frameworkDesignLogic.trim()),
  );
  const systemPromptTemplate = chooseGlobal(
    local.systemPromptTemplate,
    remote.systemPromptTemplate,
    Boolean(local.systemPromptTemplate.trim()),
    Boolean(remote.systemPromptTemplate.trim()),
  );
  const disambiguationRules = chooseGlobal(
    local.disambiguationRules,
    remote.disambiguationRules,
    local.disambiguationRules.length > 0,
    remote.disambiguationRules.length > 0,
  );
  const descriptionInjectionMode = remoteIsNewerOverall
    ? remote.descriptionInjectionMode
    : local.descriptionInjectionMode;

  const lRubric = normalizeValueRubric(local.valueRubric);
  const rRubric = normalizeValueRubric(remote.valueRubric);
  let valueRubric = lRubric;
  if (JSON.stringify(lRubric) !== JSON.stringify(rRubric)) {
    const lRubTs = lRubric.updatedAt || "";
    const rRubTs = rRubric.updatedAt || "";
    if (rRubTs > lRubTs || (rRubTs === lRubTs && remoteIsNewerOverall)) {
      valueRubric = rRubric;
      changedLocal = true;
    } else {
      valueRubric = lRubric;
      changedRemote = true;
    }
  }

  if (descriptionInjectionMode !== local.descriptionInjectionMode) changedLocal = true;
  if (descriptionInjectionMode !== remote.descriptionInjectionMode) changedRemote = true;

  const latestTs =
    (local.updatedAt || "") >= (remote.updatedAt || "")
      ? local.updatedAt
      : remote.updatedAt;

  const merged: PromptProfile = {
    version: 1,
    updatedAt: latestTs || new Date().toISOString(),
    systemPromptTemplate,
    frameworkDesignLogic,
    collectionSpecs: mergedSpecs,
    disambiguationRules,
    descriptionInjectionMode,
    valueRubric,
    importedFromPath: local.importedFromPath || remote.importedFromPath,
  };

  return {
    merged,
    changedLocal,
    changedRemote,
    localWins,
    remoteWins,
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeHtml(escaped: string): string {
  return escaped
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Serialize SyncEnvelope into a safe Zotero Standalone Note HTML body.
 * Uses compact JSON inside a dedicated `<pre data-sc-sync="v1">` tag.
 */
export function encodeSyncNoteHtml(envelope: SyncEnvelope): string {
  const specCount = Object.keys(envelope.profile.collectionSpecs).length;
  const ruleCount = envelope.profile.disambiguationRules.length;
  const compactJson = JSON.stringify(envelope);

  return [
    `<div data-schema-version="9">`,
    `<h1>[Smart Collections Sync Data · Do Not Delete]</h1>`,
    `<p><strong>Zotero Smart Collections</strong> 跨设备云同步数据载体（通过 Zotero 官方数据同步自动共享，不含 API Key）。</p>`,
    `<p>目录档案数：${specCount} ｜ 边界消歧规则：${ruleCount} ｜ 更新时间：${escapeHtml(envelope.syncedAt)}</p>`,
    `<pre id="sc-sync-payload" ${SYNC_NOTE_MARKER}>${escapeHtml(compactJson)}</pre>`,
    `</div>`,
  ].join("\n");
}

/**
 * Extract and validate SyncEnvelope from a Zotero Note HTML body.
 */
export function decodeSyncNoteHtml(noteHtml: string): SyncEnvelope | null {
  if (!noteHtml || !noteHtml.includes("sc-sync-payload")) return null;
  const match = noteHtml.match(
    /<pre[^>]*id=["']sc-sync-payload["'][^>]*>([\s\S]*?)<\/pre>/i,
  );
  if (!match || !match[1]) return null;

  try {
    const rawJson = unescapeHtml(match[1].trim());
    const parsed = JSON.parse(rawJson) as SyncEnvelope;
    if (
      parsed &&
      parsed.format === "zotero-smart-collections-sync" &&
      parsed.version === 1 &&
      parsed.profile
    ) {
      return {
        ...parsed,
        profile: normalizePromptProfile(parsed.profile),
      };
    }
  } catch {
    return null;
  }
  return null;
}
