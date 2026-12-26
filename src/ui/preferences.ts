import { LLM_PRESETS, type LLMPresetId, type OperationMode } from "../core/types.ts";
import type { SmartCollectionsService } from "../service.ts";
import { openPromptManagerDialog } from "./prompt-manager-dialog.ts";
import { openQuickTriageDialog } from "./quick-triage-dialog.ts";

export class PreferencesPaneUI {
  private paneID: string | null = null;

  constructor(
    private pluginID: string,
    private service: SmartCollectionsService,
  ) {}

  register(): void {
    if (this.paneID) return;
    this.paneID = Zotero.PreferencePanes.register({
      pluginID: this.pluginID,
      id: "smart-collections-prefs",
      src: "chrome://smart-collections/content/preferences.xhtml",
      label: "Smart Collections",
      image: "chrome://smart-collections/content/icons/icon.svg",
    });
  }

  unregister(): void {
    if (this.paneID) {
      try {
        Zotero.PreferencePanes.unregister?.(this.paneID);
      } catch {
        // ignore
      }
      this.paneID = null;
    }
  }

  /**
   * Bound by preferences.xhtml onload handler.
   */
  onPaneLoad(win: Window): void {
    const doc = win.document;
    const cfg = this.service.getConfig();

    const byId = <T extends HTMLElement>(id: string): T | null =>
      doc.getElementById(id) as T | null;

    const elModeGroup = byId<HTMLElement>("sc-pref-mode-group");
    const elThreshold = byId<HTMLInputElement>("sc-pref-threshold");
    const elAutoTag = byId<HTMLInputElement>("sc-pref-auto-tag");
    const elRemoveNonLeaf = byId<HTMLInputElement>("sc-pref-remove-nonleaf");
    const elLeafOnly = byId<HTMLInputElement>("sc-pref-leaf-only");
    const elMaxCols = byId<HTMLInputElement>("sc-pref-max-cols");
    const elTopK = byId<HTMLInputElement>("sc-pref-topk");
    const elDebounce = byId<HTMLInputElement>("sc-pref-debounce");
    const elFallbackDir = byId<HTMLInputElement>("sc-pref-fallback-dir");
    const elEnableValue = byId<HTMLInputElement>("sc-pref-enable-value");
    const elAutoValueTag = byId<HTMLInputElement>("sc-pref-auto-value-tag");
    const elValueTagPrefix = byId<HTMLInputElement>("sc-pref-value-tag-prefix");

    const elPresetGroup = byId<HTMLElement>("sc-pref-preset-group");
    const elBaseUrl = byId<HTMLInputElement>("sc-pref-llm-baseurl");
    const elApiKey = byId<HTMLInputElement>("sc-pref-llm-apikey");
    const elModel = byId<HTMLInputElement>("sc-pref-llm-model");
    const elTemp = byId<HTMLInputElement>("sc-pref-llm-temp");

    let currentMode: OperationMode = cfg.mode;
    let currentPreset: LLMPresetId = cfg.llmPreset;

    const styleSegGroup = (group: HTMLElement | null, activeVal: string): void => {
      if (!group) return;
      const btns = Array.from(group.querySelectorAll<HTMLButtonElement>(".sc-seg-btn"));
      for (const b of btns) {
        const isAct = b.dataset.value === activeVal;
        b.style.border = isAct
          ? "1px solid var(--accent-blue, #4072e5)"
          : "1px solid var(--color-border, rgba(128,128,128,0.3))";
        b.style.background = isAct
          ? "var(--accent-blue, #4072e5)"
          : "var(--fill-quinary, transparent)";
        b.style.color = isAct ? "#fff" : "inherit";
        b.style.fontWeight = isAct ? "600" : "400";
      }
    };

    const elTaxPath = byId<HTMLInputElement>("sc-pref-tax-path");
    const elCloudSync = byId<HTMLInputElement>("sc-pref-cloud-sync");
    const elExtSyncPath = byId<HTMLInputElement>("sc-pref-ext-sync-path");
    const elSyncStatus = byId<HTMLElement>("sc-pref-sync-status");
    const elTaxStatus = byId<HTMLElement>("sc-pref-tax-status");
    const elIdxStatus = byId<HTMLElement>("sc-pref-index-status");
    const elConnStatus = byId<HTMLElement>("sc-pref-conn-status");
    const elUndoList = byId<HTMLElement>("sc-pref-undo-list");

    // Populate initial values
    styleSegGroup(elModeGroup, currentMode);
    if (elThreshold) elThreshold.value = String(cfg.autoFileThreshold);
    if (elAutoTag) elAutoTag.value = cfg.autoFileTag;
    if (elRemoveNonLeaf) elRemoveNonLeaf.checked = cfg.removeNonLeafOnAutoFile;
    if (elLeafOnly) elLeafOnly.checked = cfg.leafOnly;
    if (elMaxCols) elMaxCols.value = String(cfg.maxCollections);
    if (elTopK) elTopK.value = String(cfg.topKCandidates);
    if (elDebounce) elDebounce.value = String(cfg.debounceSeconds);
    if (elFallbackDir) elFallbackDir.checked = cfg.allowFullDirectoryFallback;
    if (elEnableValue) elEnableValue.checked = cfg.enableValueAssessment;
    if (elAutoValueTag) elAutoValueTag.checked = cfg.autoApplyValueTag;
    if (elValueTagPrefix) elValueTagPrefix.value = cfg.valueTagPrefix;

    styleSegGroup(elPresetGroup, currentPreset);
    if (elBaseUrl) elBaseUrl.value = cfg.llmBaseUrl;
    if (elApiKey) elApiKey.value = cfg.llmApiKey;
    if (elModel) elModel.value = cfg.llmModel;
    if (elTemp) elTemp.value = String(cfg.llmTemperature);
    if (elTaxPath) elTaxPath.value = cfg.taxonomyFilePath;
    if (elCloudSync) elCloudSync.checked = cfg.enableCloudNoteSync;
    if (elExtSyncPath) elExtSyncPath.value = cfg.externalSyncFilePath;

    const refreshStatus = (): void => {
      const s = this.service.getIndexStatus();
      if (elIdxStatus) {
        elIdxStatus.textContent = s.building
          ? "正在构建索引..."
          : `已索引 ${s.indexedItems} 篇文献 · ${s.targetCollections} 个目标 Collection · 上次更新：${
              s.builtAt ? s.builtAt.replace("T", " ").slice(0, 19) : "未构建"
            }`;
      }
      if (elTaxStatus) {
        const ps = this.service.getPromptStats();
        elTaxStatus.textContent = `已确认 ${ps.verifiedCount} · AI草稿 ${ps.aiDraftCount} · 未维护 ${ps.emptyCount}（共 ${ps.totalTargetCount} 个目标目录${ps.driftedCount > 0 ? `，${ps.driftedCount} 个待刷新` : ""}）· 边界规则 ${ps.disambiguationCount} 条`;
      }
      if (elSyncStatus) {
        const ss = this.service.getSyncStatus();
        elSyncStatus.textContent = ss.enabled
          ? `${ss.lastSyncSummary}${ss.lastSyncedAt ? ` (${ss.lastSyncedAt.replace("T", " ").slice(0, 19)})` : ""}`
          : "云同步已关闭（仅本机存储）";
      }
      if (elUndoList) {
        elUndoList.textContent = "";
        const recent = this.service.getUndoLog().slice(0, 8);
        if (recent.length === 0) {
          elUndoList.textContent = "暂无自动/批量归档操作记录。";
        } else {
          for (const rec of recent) {
            const row = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
            row.setAttribute(
              "style",
              "display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0;border-bottom:1px solid #8882;font-size:12px;",
            );
            const txt = doc.createElementNS("http://www.w3.org/1999/xhtml", "span");
            txt.textContent = `[${rec.source}] ${rec.itemTitle.slice(0, 42)} (+${rec.addedCollectionKeys.length} / -${rec.removedCollectionKeys.length})${
              rec.undone ? " [已撤销]" : ""
            }`;
            row.appendChild(txt);

            if (!rec.undone) {
              const btn = doc.createElementNS("http://www.w3.org/1999/xhtml", "button");
              btn.setAttribute("type", "button");
              btn.textContent = "撤销";
              btn.addEventListener("click", async () => {
                await this.service.undoByRecordId(rec.id);
                refreshStatus();
              });
              row.appendChild(btn);
            }
            elUndoList.appendChild(row);
          }
        }
      }
    };

    refreshStatus();

    const saveCurrent = async (): Promise<void> => {
      await this.service.updateConfig({
        mode: currentMode,
        autoFileThreshold: Number(elThreshold?.value ?? cfg.autoFileThreshold),
        autoFileTag: elAutoTag?.value ?? cfg.autoFileTag,
        removeNonLeafOnAutoFile: Boolean(elRemoveNonLeaf?.checked),
        leafOnly: Boolean(elLeafOnly?.checked),
        maxCollections: Number(elMaxCols?.value ?? cfg.maxCollections),
        topKCandidates: Number(elTopK?.value ?? cfg.topKCandidates),
        debounceSeconds: Number(elDebounce?.value ?? cfg.debounceSeconds),
        allowFullDirectoryFallback: Boolean(elFallbackDir?.checked),
        enableValueAssessment: Boolean(elEnableValue?.checked),
        autoApplyValueTag: Boolean(elAutoValueTag?.checked),
        valueTagPrefix: elValueTagPrefix?.value ?? cfg.valueTagPrefix,
        llmPreset: currentPreset,
        llmBaseUrl: elBaseUrl?.value ?? cfg.llmBaseUrl,
        llmApiKey: elApiKey?.value ?? cfg.llmApiKey,
        llmModel: elModel?.value ?? cfg.llmModel,
        llmTemperature: Number(elTemp?.value ?? cfg.llmTemperature),
        taxonomyFilePath: elTaxPath?.value ?? cfg.taxonomyFilePath,
        enableCloudNoteSync: Boolean(elCloudSync?.checked),
        externalSyncFilePath: elExtSyncPath?.value ?? cfg.externalSyncFilePath,
      });
      refreshStatus();
    };

    if (elModeGroup) {
      for (const b of Array.from(elModeGroup.querySelectorAll<HTMLButtonElement>(".sc-seg-btn"))) {
        b.addEventListener("click", () => {
          const v = b.dataset.value as OperationMode;
          if (!v) return;
          currentMode = v;
          styleSegGroup(elModeGroup, currentMode);
          void saveCurrent();
        });
      }
    }

    if (elPresetGroup) {
      for (const b of Array.from(elPresetGroup.querySelectorAll<HTMLButtonElement>(".sc-seg-btn"))) {
        b.addEventListener("click", () => {
          const pid = b.dataset.value as LLMPresetId;
          if (!pid) return;
          currentPreset = pid;
          styleSegGroup(elPresetGroup, currentPreset);
          const preset = LLM_PRESETS[pid];
          if (preset && pid !== "custom") {
            if (elBaseUrl) elBaseUrl.value = preset.baseUrl;
            if (elModel) elModel.value = preset.defaultModel;
          }
          void saveCurrent();
        });
      }
    }

    const autoSaveNodes = [
      elThreshold,
      elAutoTag,
      elRemoveNonLeaf,
      elLeafOnly,
      elMaxCols,
      elTopK,
      elDebounce,
      elFallbackDir,
      elEnableValue,
      elAutoValueTag,
      elValueTagPrefix,
      elBaseUrl,
      elApiKey,
      elModel,
      elTemp,
      elTaxPath,
      elCloudSync,
      elExtSyncPath,
    ];
    for (const node of autoSaveNodes) {
      node?.addEventListener("change", () => {
        void saveCurrent();
      });
    }

    byId<HTMLButtonElement>("sc-pref-btn-test-llm")?.addEventListener("click", async () => {
      await saveCurrent();
      if (elConnStatus) elConnStatus.textContent = "测试中...";
      const res = await this.service.testConnection();
      if (elConnStatus) {
        elConnStatus.textContent = res.ok ? `✓ ${res.message}` : `✗ ${res.message}`;
        elConnStatus.style.color = res.ok ? "#15803d" : "#b91c1c";
      }
    });

    byId<HTMLButtonElement>("sc-pref-btn-browse-tax")?.addEventListener("click", async () => {
      try {
        const fp = Components.classes["@mozilla.org/filepicker;1"].createInstance(
          Components.interfaces.nsIFilePicker,
        );
        fp.init(win, "选择分类规范 Markdown 文件", Components.interfaces.nsIFilePicker.modeOpen);
        fp.appendFilter("Markdown", "*.md; *.markdown; *.txt");
        fp.appendFilters(Components.interfaces.nsIFilePicker.filterAll);
        fp.open((rv: number) => {
          if (rv === Components.interfaces.nsIFilePicker.returnOK && fp.file?.path) {
            if (elTaxPath) elTaxPath.value = fp.file.path;
            void saveCurrent();
          }
        });
      } catch (err) {
        if (elTaxStatus) elTaxStatus.textContent = `无法打开文件选择器：${String(err)}`;
      }
    });

    byId<HTMLButtonElement>("sc-pref-btn-open-prompt-mgr")?.addEventListener("click", () => {
      openPromptManagerDialog(this.service);
    });

    byId<HTMLButtonElement>("sc-pref-btn-open-quick-triage")?.addEventListener("click", () => {
      openQuickTriageDialog(this.service);
    });

    byId<HTMLButtonElement>("sc-pref-btn-open-value-rubric")?.addEventListener("click", () => {
      openPromptManagerDialog(this.service, { initialTab: "value" });
    });

    byId<HTMLButtonElement>("sc-pref-btn-reload-tax")?.addEventListener("click", async () => {
      await saveCurrent();
      await this.service.reloadTaxonomyRules();
      this.service.engine.setTaxonomyRules(this.service.getTaxonomyRules());
      refreshStatus();
    });

    byId<HTMLButtonElement>("sc-pref-btn-browse-ext-sync")?.addEventListener("click", () => {
      try {
        const fp = Components.classes["@mozilla.org/filepicker;1"].createInstance(
          Components.interfaces.nsIFilePicker,
        );
        fp.init(win, "选择或新建外部同步 JSON 文件", Components.interfaces.nsIFilePicker.modeSave);
        fp.defaultString = "smart-collections-profile.json";
        fp.appendFilter("JSON", "*.json");
        fp.open((rv: number) => {
          if (
            (rv === Components.interfaces.nsIFilePicker.returnOK ||
              rv === Components.interfaces.nsIFilePicker.returnReplace) &&
            fp.file?.path
          ) {
            if (elExtSyncPath) elExtSyncPath.value = fp.file.path;
            void saveCurrent();
          }
        });
      } catch {
        // ignore
      }
    });

    byId<HTMLButtonElement>("sc-pref-btn-sync-now")?.addEventListener("click", async () => {
      await saveCurrent();
      if (elSyncStatus) elSyncStatus.textContent = "正在执行双向同步...";
      const res = await this.service.syncProfileWithZoteroCloud({ pushIfMissing: true });
      if (elSyncStatus) {
        elSyncStatus.textContent = res.ok ? `✓ ${res.message}` : `✗ ${res.message}`;
      }
      refreshStatus();
    });

    byId<HTMLButtonElement>("sc-pref-btn-rebuild")?.addEventListener("click", async () => {
      if (elIdxStatus) elIdxStatus.textContent = "正在重建本地 BM25 索引...";
      await this.service.rebuildIndex((done, total) => {
        if (elIdxStatus) {
          elIdxStatus.textContent = `正在重建索引：${done} / ${total}...`;
        }
      });
      refreshStatus();
    });
  }
}
