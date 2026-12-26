import {
  DEFAULT_CONFIG,
  type LLMPresetId,
  type OperationMode,
  type PluginConfig,
} from "../core/types.ts";

export const PREF_PREFIX = "extensions.zotero.smart-collections.";

function getPref<T>(key: string, fallback: T): T {
  try {
    const val = Zotero.Prefs.get(PREF_PREFIX + key, true);
    if (val === undefined || val === null) return fallback;
    return val as T;
  } catch {
    return fallback;
  }
}

function setPref(key: string, value: string | number | boolean): void {
  Zotero.Prefs.set(PREF_PREFIX + key, value, true);
}

function getNumberPref(key: string, fallback: number, min: number, max: number): number {
  const raw = getPref<string | number>(key, fallback);
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

export function loadConfig(): PluginConfig {
  const modeRaw = getPref<string>("mode", DEFAULT_CONFIG.mode);
  const mode: OperationMode =
    modeRaw === "hybrid-auto" || modeRaw === "confirm-only" || modeRaw === "disabled"
      ? modeRaw
      : DEFAULT_CONFIG.mode;

  const presetRaw = getPref<string>("llmPreset", DEFAULT_CONFIG.llmPreset);
  const llmPreset: LLMPresetId =
    presetRaw === "deepseek" ||
    presetRaw === "openai" ||
    presetRaw === "qwen" ||
    presetRaw === "openrouter" ||
    presetRaw === "ollama" ||
    presetRaw === "custom"
      ? presetRaw
      : DEFAULT_CONFIG.llmPreset;

  const enabledLibsRaw = getPref<string>("enabledLibraryIDs", "");
  const enabledLibraryIDs = enabledLibsRaw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);

  return {
    mode,
    autoFileThreshold: getNumberPref("autoFileThreshold", DEFAULT_CONFIG.autoFileThreshold, 0.5, 0.99),
    autoFileTag: getPref<string>("autoFileTag", DEFAULT_CONFIG.autoFileTag).trim(),
    removeNonLeafOnAutoFile: Boolean(
      getPref<boolean>("removeNonLeafOnAutoFile", DEFAULT_CONFIG.removeNonLeafOnAutoFile),
    ),
    leafOnly: Boolean(getPref<boolean>("leafOnly", DEFAULT_CONFIG.leafOnly)),
    maxCollections: Math.round(getNumberPref("maxCollections", DEFAULT_CONFIG.maxCollections, 1, 8)),
    topKCandidates: Math.round(getNumberPref("topKCandidates", DEFAULT_CONFIG.topKCandidates, 5, 25)),
    debounceSeconds: Math.round(getNumberPref("debounceSeconds", DEFAULT_CONFIG.debounceSeconds, 1, 30)),
    batchConcurrency: Math.round(getNumberPref("batchConcurrency", DEFAULT_CONFIG.batchConcurrency, 1, 10)),
    fulltextMaxChars: Math.round(
      getNumberPref("fulltextMaxChars", DEFAULT_CONFIG.fulltextMaxChars, 1000, 12000),
    ),
    taxonomyFilePath: getPref<string>("taxonomyFilePath", DEFAULT_CONFIG.taxonomyFilePath).trim(),
    taxonomyInlineText: getPref<string>("taxonomyInlineText", DEFAULT_CONFIG.taxonomyInlineText),
    llmPreset,
    llmBaseUrl: getPref<string>("llmBaseUrl", DEFAULT_CONFIG.llmBaseUrl).trim(),
    llmApiKey: getPref<string>("llmApiKey", DEFAULT_CONFIG.llmApiKey).trim(),
    llmModel: getPref<string>("llmModel", DEFAULT_CONFIG.llmModel).trim(),
    llmTemperature: getNumberPref("llmTemperature", DEFAULT_CONFIG.llmTemperature, 0, 1),
    llmTimeoutMs: Math.round(getNumberPref("llmTimeoutMs", DEFAULT_CONFIG.llmTimeoutMs, 5000, 120000)),
    allowFullDirectoryFallback: Boolean(
      getPref<boolean>("allowFullDirectoryFallback", DEFAULT_CONFIG.allowFullDirectoryFallback),
    ),
    enableValueAssessment: Boolean(
      getPref<boolean>("enableValueAssessment", DEFAULT_CONFIG.enableValueAssessment),
    ),
    autoApplyValueTag: Boolean(
      getPref<boolean>("autoApplyValueTag", DEFAULT_CONFIG.autoApplyValueTag),
    ),
    valueTagPrefix:
      getPref<string>("valueTagPrefix", DEFAULT_CONFIG.valueTagPrefix).trim() ||
      DEFAULT_CONFIG.valueTagPrefix,
    enableCloudNoteSync: Boolean(
      getPref<boolean>("enableCloudNoteSync", DEFAULT_CONFIG.enableCloudNoteSync),
    ),
    externalSyncFilePath: getPref<string>(
      "externalSyncFilePath",
      DEFAULT_CONFIG.externalSyncFilePath,
    ).trim(),
    enabledLibraryIDs,
  };
}

export function saveConfig(patch: Partial<PluginConfig>): PluginConfig {
  if (patch.mode !== undefined) setPref("mode", patch.mode);
  if (patch.autoFileThreshold !== undefined)
    setPref("autoFileThreshold", String(patch.autoFileThreshold));
  if (patch.autoFileTag !== undefined) setPref("autoFileTag", patch.autoFileTag);
  if (patch.removeNonLeafOnAutoFile !== undefined)
    setPref("removeNonLeafOnAutoFile", patch.removeNonLeafOnAutoFile);
  if (patch.leafOnly !== undefined) setPref("leafOnly", patch.leafOnly);
  if (patch.maxCollections !== undefined) setPref("maxCollections", patch.maxCollections);
  if (patch.topKCandidates !== undefined) setPref("topKCandidates", patch.topKCandidates);
  if (patch.debounceSeconds !== undefined) setPref("debounceSeconds", patch.debounceSeconds);
  if (patch.batchConcurrency !== undefined) setPref("batchConcurrency", patch.batchConcurrency);
  if (patch.fulltextMaxChars !== undefined) setPref("fulltextMaxChars", patch.fulltextMaxChars);
  if (patch.taxonomyFilePath !== undefined) setPref("taxonomyFilePath", patch.taxonomyFilePath);
  if (patch.taxonomyInlineText !== undefined)
    setPref("taxonomyInlineText", patch.taxonomyInlineText);
  if (patch.llmPreset !== undefined) setPref("llmPreset", patch.llmPreset);
  if (patch.llmBaseUrl !== undefined) setPref("llmBaseUrl", patch.llmBaseUrl);
  if (patch.llmApiKey !== undefined) setPref("llmApiKey", patch.llmApiKey);
  if (patch.llmModel !== undefined) setPref("llmModel", patch.llmModel);
  if (patch.llmTemperature !== undefined) setPref("llmTemperature", String(patch.llmTemperature));
  if (patch.llmTimeoutMs !== undefined) setPref("llmTimeoutMs", patch.llmTimeoutMs);
  if (patch.allowFullDirectoryFallback !== undefined)
    setPref("allowFullDirectoryFallback", patch.allowFullDirectoryFallback);
  if (patch.enableValueAssessment !== undefined)
    setPref("enableValueAssessment", patch.enableValueAssessment);
  if (patch.autoApplyValueTag !== undefined)
    setPref("autoApplyValueTag", patch.autoApplyValueTag);
  if (patch.valueTagPrefix !== undefined)
    setPref("valueTagPrefix", patch.valueTagPrefix.trim() || DEFAULT_CONFIG.valueTagPrefix);
  if (patch.enableCloudNoteSync !== undefined)
    setPref("enableCloudNoteSync", patch.enableCloudNoteSync);
  if (patch.externalSyncFilePath !== undefined)
    setPref("externalSyncFilePath", patch.externalSyncFilePath);
  if (patch.enabledLibraryIDs !== undefined)
    setPref("enabledLibraryIDs", patch.enabledLibraryIDs.join(","));

  return loadConfig();
}

export function isLibraryEnabled(config: PluginConfig, libraryID: number): boolean {
  const userLibID = Zotero.Libraries.userLibraryID;
  if (config.enabledLibraryIDs.length === 0) {
    return libraryID === userLibID;
  }
  return config.enabledLibraryIDs.includes(libraryID);
}
