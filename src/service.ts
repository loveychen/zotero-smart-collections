import { DualChannelBM25Engine } from "./core/bm25-engine.ts";
import { evaluateRecommendation } from "./core/decision-gate.ts";
import {
  buildLLMPrompt,
  extractJsonObject,
  requestLLMRecommendation,
  requestLLMTextCompletion,
  testLLMConnection,
  type PromptPayload,
} from "./core/llm-client.ts";
import {
  buildCollectionColdStartPrompt,
  buildFrameworkDraftPrompt,
  buildOfflineColdStartSpec,
  createDefaultPromptProfile,
  importMarkdownIntoProfile,
  isCollectionSpecDrifted,
  isCollectionSpecPopulated,
  normalizePromptProfile,
  parseColdStartSpecJson,
  promptProfileToRuleSet,
} from "./core/prompt-manager.ts";
import type {
  CollectionSpec,
  LLMRecommendation,
  PluginConfig,
  PromptProfile,
  RecommendationResult,
  TaxonomyRuleSet,
  UndoRecord,
} from "./core/types.ts";
import {
  mergePromptProfiles,
  type SyncEnvelope,
} from "./core/sync-merge.ts";
import { ZoteroCloudNoteSync } from "./zotero/cloud-sync.ts";
import { zoteroHttpRequester } from "./zotero/http.ts";
import { isLibraryEnabled, loadConfig, saveConfig } from "./zotero/prefs.ts";
import {
  ZoteroRepository,
  type LibraryCollectionsSnapshot,
} from "./zotero/repository.ts";
import { PluginStorage } from "./zotero/storage.ts";
import { ZoteroLibraryWatcher } from "./zotero/watcher.ts";

export interface BatchRunControl {
  cancelled: boolean;
}

export interface BatchProgress {
  done: number;
  total: number;
  currentTitle: string;
  autoFiled: number;
  needsReview: number;
  offline: number;
  failed: number;
}

export type ServiceChangeListener = (itemKey?: string) => void;

export class SmartCollectionsService {
  readonly engine = new DualChannelBM25Engine();
  readonly repo = new ZoteroRepository();
  readonly storage = new PluginStorage();
  readonly cloudSync = new ZoteroCloudNoteSync();
  readonly watcher: ZoteroLibraryWatcher;

  private config: PluginConfig = loadConfig();
  private collectionsSnapshot: LibraryCollectionsSnapshot | null = null;
  private promptProfile: PromptProfile = createDefaultPromptProfile();
  private rules: TaxonomyRuleSet | null = null;
  private recommendations: Record<string, RecommendationResult> = {};
  private undoLog: UndoRecord[] = [];
  private listeners = new Set<ServiceChangeListener>();

  private indexReady = false;
  private indexBuilding = false;
  private indexSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private syncNoteKey: string | null = null;
  private lastSyncedAt = "";
  private lastSyncSummary = "尚未同步";
  private rootURI = "";

  constructor() {
    this.watcher = new ZoteroLibraryWatcher({
      getDebounceMs: () => this.config.debounceSeconds * 1000,
      isAutoEnabled: () => this.config.mode !== "disabled",
      isLibraryEnabled: (libID) => isLibraryEnabled(this.config, libID),
      isSelfMutating: (itemID) => this.repo.isSelfMutating(itemID),
      isSyncNoteSelfMutating: (itemID) => this.cloudSync.isSelfMutating(itemID),
      onSyncNoteRemoteChanged: async () => {
        if (this.config.enableCloudNoteSync) {
          await this.syncProfileWithZoteroCloud({ pushIfMissing: false });
        }
      },
      onItemReadyForAutoRecommend: async (itemID) => {
        await this.recommendItem(itemID, {
          allowAutoFile: true,
          forceBM25Only: false,
          waitForFulltext: true,
        });
      },
      onItemIndexDirty: async (itemID, deleted) => {
        await this.handleIndexItemChange(itemID, deleted);
      },
      onCollectionsChanged: async (addedCollectionNames) => {
        await this.refreshCollectionsTree();
        if (addedCollectionNames.length > 0 && this.config.mode !== "disabled") {
          const label = addedCollectionNames.slice(0, 2).join("、");
          this.showToast(
            "Smart Collections · 检测到新建目录",
            `目录「${label}」尚未维护描述与准入规则，可右键目录一键冷启动生成。`,
          );
        }
      },
    });
  }

  getConfig(): PluginConfig {
    return this.config;
  }

  getTaxonomyRules(): TaxonomyRuleSet | null {
    return this.rules;
  }

  getPromptProfile(): PromptProfile {
    return this.promptProfile;
  }

  getPromptStats(): {
    describedCount: number;
    verifiedCount: number;
    aiDraftCount: number;
    emptyCount: number;
    driftedCount: number;
    totalTargetCount: number;
    disambiguationCount: number;
    frameworkChars: number;
    injectionMode: PromptProfile["descriptionInjectionMode"];
  } {
    const targets = this.engine.getTargetCollections();
    const targetList =
      targets.length > 0
        ? targets
        : this.getCollectionsSnapshot().collections.filter((c) =>
            this.config.leafOnly ? c.isLeaf : true,
          );
    let verifiedCount = 0;
    let aiDraftCount = 0;
    let emptyCount = 0;
    let driftedCount = 0;

    for (const c of targetList) {
      const spec = this.promptProfile.collectionSpecs[c.key];
      if (!isCollectionSpecPopulated(spec)) {
        emptyCount++;
      } else if (spec!.status === "verified") {
        verifiedCount++;
      } else {
        aiDraftCount++;
      }
      if (isCollectionSpecDrifted(spec, c.itemCount)) {
        driftedCount++;
      }
    }
    return {
      describedCount: verifiedCount + aiDraftCount,
      verifiedCount,
      aiDraftCount,
      emptyCount,
      driftedCount,
      totalTargetCount: targetList.length,
      disambiguationCount: this.promptProfile.disambiguationRules.length,
      frameworkChars: this.promptProfile.frameworkDesignLogic.trim().length,
      injectionMode: this.promptProfile.descriptionInjectionMode,
    };
  }

  getCollectionsSnapshot(): LibraryCollectionsSnapshot {
    if (!this.collectionsSnapshot) {
      this.collectionsSnapshot = this.repo.loadCollections(
        Zotero.Libraries.userLibraryID,
      );
    }
    return this.collectionsSnapshot;
  }

  getCachedRecommendation(itemKey: string): RecommendationResult | null {
    return this.recommendations[itemKey] ?? null;
  }

  getUndoLog(): UndoRecord[] {
    return this.undoLog;
  }

  getLatestUndoForItem(itemKey: string): UndoRecord | null {
    return (
      this.undoLog.find((r) => r.itemKey === itemKey && !r.undone) ?? null
    );
  }

  getSyncStatus(): {
    enabled: boolean;
    noteKey: string | null;
    lastSyncedAt: string;
    lastSyncSummary: string;
    externalSyncFilePath: string;
  } {
    return {
      enabled: this.config.enableCloudNoteSync,
      noteKey: this.syncNoteKey,
      lastSyncedAt: this.lastSyncedAt,
      lastSyncSummary: this.lastSyncSummary,
      externalSyncFilePath: this.config.externalSyncFilePath,
    };
  }

  getIndexStatus(): {
    ready: boolean;
    building: boolean;
    indexedItems: number;
    targetCollections: number;
    builtAt: string;
    rulesDescriptions: number;
    rulesDisambiguations: number;
  } {
    const s = this.engine.stats;
    return {
      ready: this.indexReady,
      building: this.indexBuilding,
      indexedItems: s.indexedItems,
      targetCollections: s.targetCollections,
      builtAt: s.builtAt,
      rulesDescriptions: this.rules ? Object.keys(this.rules.descriptionsByKey).length : 0,
      rulesDisambiguations: this.rules ? this.rules.disambiguationRules.length : 0,
    };
  }

  subscribe(listener: ServiceChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifyListeners(itemKey?: string): void {
    for (const fn of this.listeners) {
      try {
        fn(itemKey);
      } catch {
        // ignore listener errors
      }
    }
  }

  async startup(rootURI: string): Promise<void> {
    this.rootURI = rootURI;
    this.config = loadConfig();
    this.watcher.setConcurrency(this.config.batchConcurrency);

    this.recommendations = await this.storage.loadRecommendations();
    this.undoLog = await this.storage.loadUndoLog();
    this.collectionsSnapshot = this.repo.loadCollections(Zotero.Libraries.userLibraryID);
    await this.loadOrInitPromptProfile();

    // Sync profile with Zotero's native cloud Sync Note (auto-imports local 51-leaf profile into Zotero on first run)
    if (this.config.enableCloudNoteSync) {
      void this.syncProfileWithZoteroCloud({ pushIfMissing: true }).catch((err) => {
        Zotero.debug(`[SmartCollections] Startup cloud sync failed: ${String(err)}`);
      });
    }

    // Load cached BM25 index first for instant cold start; rebuild in background if missing
    const cached = await this.storage.loadBM25Index();
    if (cached && cached.version === 1 && cached.leafOnly === this.config.leafOnly) {
      try {
        this.engine.deserialize(cached, this.rules);
        // Sync collection tree with live Zotero state
        this.engine.updateCollections(
          this.collectionsSnapshot.collections,
          this.config.leafOnly,
        );
        this.indexReady = true;
      } catch (err) {
        Zotero.debug(`[SmartCollections] Cached index corrupt, will rebuild: ${String(err)}`);
      }
    }

    if (!this.indexReady) {
      // Build asynchronously without blocking Zotero startup
      void this.rebuildIndex().catch((err) => {
        Zotero.logError(err);
      });
    }

    this.watcher.start();
  }

  shutdown(): void {
    this.watcher.stop();
    if (this.indexSaveTimer) {
      clearTimeout(this.indexSaveTimer);
      this.indexSaveTimer = null;
    }
    this.listeners.clear();
  }

  async updateConfig(patch: Partial<PluginConfig>): Promise<PluginConfig> {
    const prevLeafOnly = this.config.leafOnly;
    const prevTaxPath = this.config.taxonomyFilePath;
    const prevTaxInline = this.config.taxonomyInlineText;

    this.config = saveConfig(patch);
    this.watcher.setConcurrency(this.config.batchConcurrency);

    if (
      this.config.taxonomyFilePath !== prevTaxPath ||
      this.config.taxonomyInlineText !== prevTaxInline
    ) {
      await this.reloadTaxonomyRules();
      this.engine.setTaxonomyRules(this.rules);
    }

    if (this.config.leafOnly !== prevLeafOnly) {
      await this.rebuildIndex();
    }

    this.notifyListeners();
    return this.config;
  }

  async loadOrInitPromptProfile(): Promise<PromptProfile> {
    const saved = await this.storage.loadPromptProfile();
    if (saved) {
      this.promptProfile = normalizePromptProfile(saved);
    } else {
      this.promptProfile = createDefaultPromptProfile();
      // Auto-hydrate from configured taxonomyFilePath on first launch if present
      if (this.config.taxonomyFilePath) {
        const md = await this.storage.readExternalTextFile(this.config.taxonomyFilePath);
        if (md) {
          const imported = importMarkdownIntoProfile({
            profile: this.promptProfile,
            markdown: md,
            collections: this.getCollectionsSnapshot().collections,
            sourcePath: this.config.taxonomyFilePath,
            overwriteExisting: true,
          });
          this.promptProfile = imported.profile;
          await this.storage.savePromptProfile(this.promptProfile);
        }
      }
    }
    this.syncRulesFromPromptProfile();
    return this.promptProfile;
  }

  private syncRulesFromPromptProfile(): void {
    const cols = this.getCollectionsSnapshot().collections;
    this.rules = promptProfileToRuleSet(this.promptProfile, cols);
    this.engine.setTaxonomyRules(this.rules);
  }

  async savePromptProfile(
    nextProfile: PromptProfile,
    options: { skipCloudPush?: boolean } = {},
  ): Promise<PromptProfile> {
    this.promptProfile = normalizePromptProfile({
      ...nextProfile,
      version: 1,
      updatedAt: new Date().toISOString(),
    });
    await this.storage.savePromptProfile(this.promptProfile);
    this.syncRulesFromPromptProfile();

    // Optional Scheme B: mirror to user-chosen external JSON file (e.g. Git repo / iCloud)
    if (this.config.externalSyncFilePath) {
      try {
        await this.storage.writeExternalTextFile(
          this.config.externalSyncFilePath,
          JSON.stringify(this.promptProfile, null, 2),
        );
      } catch (err) {
        Zotero.debug(`[SmartCollections] External sync file write failed: ${String(err)}`);
      }
    }

    // Scheme A: push to Zotero native Sync Note so Zotero cloud sync delivers it to all devices
    if (this.config.enableCloudNoteSync && !options.skipCloudPush) {
      void this.pushProfileToCloudNote().catch((err) => {
        Zotero.debug(`[SmartCollections] Push to cloud sync note failed: ${String(err)}`);
      });
    }

    this.notifyListeners();
    return this.promptProfile;
  }

  private buildSyncEnvelope(profile: PromptProfile): SyncEnvelope {
    return {
      format: "zotero-smart-collections-sync",
      version: 1,
      syncedAt: new Date().toISOString(),
      profile,
      sharedSettings: {
        leafOnly: this.config.leafOnly,
        maxCollections: this.config.maxCollections,
        autoFileThreshold: this.config.autoFileThreshold,
        autoFileTag: this.config.autoFileTag,
        removeNonLeafOnAutoFile: this.config.removeNonLeafOnAutoFile,
        allowFullDirectoryFallback: this.config.allowFullDirectoryFallback,
      },
    };
  }

  private async pushProfileToCloudNote(): Promise<{ noteKey: string; bytes: number }> {
    const libID = Zotero.Libraries.userLibraryID;
    const envelope = this.buildSyncEnvelope(this.promptProfile);
    const res = await this.cloudSync.writeRemoteEnvelope(libID, envelope);
    this.syncNoteKey = res.noteKey;
    this.lastSyncedAt = envelope.syncedAt;
    this.lastSyncSummary = `已同步至 Zotero 云端 Note [${res.noteKey}]（${(res.bytes / 1024).toFixed(1)} KB）`;
    return { noteKey: res.noteKey, bytes: res.bytes };
  }

  /**
   * Bidirectional Per-Collection LWW sync with Zotero's native Sync Note (+ optional external JSON file).
   */
  async syncProfileWithZoteroCloud(
    options: { pushIfMissing?: boolean } = {},
  ): Promise<{ ok: boolean; message: string; noteKey: string | null }> {
    const libID = Zotero.Libraries.userLibraryID;
    try {
      // Optional external file pull merge first if configured
      if (this.config.externalSyncFilePath) {
        const extRaw = await this.storage.readExternalTextFile(
          this.config.externalSyncFilePath,
        );
        if (extRaw) {
          try {
            const extParsed = normalizePromptProfile(JSON.parse(extRaw) as Partial<PromptProfile>);
            const extMerge = mergePromptProfiles(this.promptProfile, extParsed);
            if (extMerge.changedLocal) {
              this.promptProfile = extMerge.merged;
              await this.storage.savePromptProfile(this.promptProfile);
              this.syncRulesFromPromptProfile();
            }
          } catch {
            // ignore invalid external JSON
          }
        }
      }

      const remote = await this.cloudSync.readRemoteEnvelope(libID);
      if (!remote) {
        if (options.pushIfMissing !== false) {
          const pushed = await this.pushProfileToCloudNote();
          this.notifyListeners();
          return {
            ok: true,
            noteKey: pushed.noteKey,
            message: `已创建 Zotero 云同步 Note [${pushed.noteKey}]，共写入 ${Object.keys(this.promptProfile.collectionSpecs).length} 个目录档案（${(pushed.bytes / 1024).toFixed(1)} KB）。`,
          };
        }
        return { ok: true, noteKey: null, message: "云端尚无同步 Note。" };
      }

      this.syncNoteKey = remote.noteKey;
      const merge = mergePromptProfiles(this.promptProfile, remote.envelope.profile);

      if (merge.changedLocal) {
        this.promptProfile = merge.merged;
        await this.storage.savePromptProfile(this.promptProfile);
        this.syncRulesFromPromptProfile();
        if (this.config.externalSyncFilePath) {
          await this.storage
            .writeExternalTextFile(
              this.config.externalSyncFilePath,
              JSON.stringify(this.promptProfile, null, 2),
            )
            .catch(() => {});
        }
      }

      if (merge.changedRemote) {
        await this.pushProfileToCloudNote();
      } else {
        this.lastSyncedAt = new Date().toISOString();
      }

      const msg =
        merge.changedLocal || merge.changedRemote
          ? `双向合并完成（本地胜出 ${merge.localWins} 项 · 云端胜出 ${merge.remoteWins} 项）· Note [${remote.noteKey}]`
          : `已是最新（与云端 Note [${remote.noteKey}] 一致）`;
      this.lastSyncSummary = msg;
      this.notifyListeners();
      return { ok: true, noteKey: remote.noteKey, message: msg };
    } catch (err) {
      const msg = `同步失败：${err instanceof Error ? err.message : String(err)}`;
      this.lastSyncSummary = msg;
      this.notifyListeners();
      return { ok: false, noteKey: this.syncNoteKey, message: msg };
    }
  }

  async importTaxonomyMarkdownToProfile(params: {
    filePath?: string;
    markdown?: string;
    overwriteExisting?: boolean;
  }): Promise<{
    importedDescriptions: number;
    importedRules: number;
    importedFramework: boolean;
  }> {
    let raw = params.markdown ?? "";
    if (!raw && params.filePath) {
      const fromFile = await this.storage.readExternalTextFile(params.filePath);
      if (!fromFile) {
        throw new Error(`无法读取文件：${params.filePath}`);
      }
      raw = fromFile;
    }
    const res = importMarkdownIntoProfile({
      profile: this.promptProfile,
      markdown: raw,
      collections: this.getCollectionsSnapshot().collections,
      sourcePath: params.filePath,
      overwriteExisting: params.overwriteExisting ?? true,
    });
    await this.savePromptProfile(res.profile);
    if (params.filePath) {
      this.config = saveConfig({ taxonomyFilePath: params.filePath });
    }
    return {
      importedDescriptions: res.importedDescriptions,
      importedRules: res.importedRules,
      importedFramework: res.importedFramework,
    };
  }

  async reloadTaxonomyRules(): Promise<TaxonomyRuleSet | null> {
    if (this.config.taxonomyFilePath) {
      const fromFile = await this.storage.readExternalTextFile(
        this.config.taxonomyFilePath,
      );
      if (fromFile) {
        const imported = importMarkdownIntoProfile({
          profile: this.promptProfile,
          markdown: fromFile,
          collections: this.getCollectionsSnapshot().collections,
          sourcePath: this.config.taxonomyFilePath,
          overwriteExisting: true,
        });
        await this.savePromptProfile(imported.profile);
        return this.rules;
      }
    }
    this.syncRulesFromPromptProfile();
    return this.rules;
  }

  async previewPromptForItem(itemID?: number): Promise<{
    itemTitle: string;
    prompt: PromptPayload;
  }> {
    await this.ensureIndexReady();
    const cols = this.getCollectionsSnapshot();
    let doc = itemID
      ? await this.repo.getItemDocumentById(itemID, cols.idToKey, {
          includeFulltext: true,
          includeNotes: true,
          triggerIndexingIfMissing: false,
          fulltextMaxChars: this.config.fulltextMaxChars,
        })
      : null;

    if (!doc) {
      doc = {
        id: 0,
        key: "PREVIEW0",
        libraryID: Zotero.Libraries.userLibraryID,
        itemType: "journalArticle",
        title: "Sample Preview: Self-Improving Agent Skills with Production Evaluation Harness",
        abstractNote:
          "A sample document used to preview your compiled System Prompt, Collection Framework Design Logic, per-collection descriptions, and BM25 candidates.",
        tags: ["agent", "skills", "eval"],
        creators: ["Preview Author"],
        publicationTitle: "Preview Venue",
        date: "2026",
        notesExcerpt: "",
        fulltextExcerpt: "",
        collectionKeys: [],
        dateModified: new Date().toISOString(),
      };
    }

    const bm25 = this.engine.query(doc, {
      topK: this.config.topKCandidates,
      excludeItemKey: doc.key,
    });
    const prompt = buildLLMPrompt({
      item: doc,
      candidates: bm25.candidates,
      allTargetCollections: this.engine.getTargetCollections(),
      rules: this.rules,
      promptProfile: this.promptProfile,
      config: this.config,
    });
    return { itemTitle: doc.title || doc.key, prompt };
  }

  /**
   * Stage 1 Cold-Start (Offline zero-LLM): uses local BM25/TF-IDF centroid terms
   * and representative library items to bootstrap a structured CollectionSpec.
   */
  async coldStartCollectionOffline(collectionKey: string): Promise<CollectionSpec> {
    await this.ensureIndexReady();
    const cols = this.getCollectionsSnapshot();
    const target = cols.byKey.get(collectionKey);
    if (!target) {
      throw new Error(`未找到目录 ${collectionKey}`);
    }
    const siblingNames = cols.collections
      .filter((c) => c.parentKey === target.parentKey && c.key !== target.key)
      .map((c) => c.name);
    const topTerms = this.engine.getCollectionCharacteristicTerms(collectionKey, 15);
    const anchors = this.engine.getCollectionRepresentativeAnchors(collectionKey, 3);

    return buildOfflineColdStartSpec({
      collection: target,
      topCentroidTerms: topTerms,
      anchorItems: anchors,
      siblingNames,
    });
  }

  /**
   * Stage 1 Cold-Start (AI-assisted): combines local TF-IDF characteristic terms,
   * representative sample items, sibling specs, and framework design logic to draft
   * a full CollectionSpec (summary + admissionCriteria + exclusionCriteria + keywords + anchors).
   */
  async coldStartCollectionAI(collectionKey: string): Promise<CollectionSpec> {
    await this.ensureIndexReady();
    const cols = this.getCollectionsSnapshot();
    const target = cols.byKey.get(collectionKey);
    if (!target) {
      throw new Error(`未找到目录 ${collectionKey}`);
    }
    const siblingSpecs = cols.collections
      .filter((c) => c.parentKey === target.parentKey && c.key !== target.key)
      .map((c) => ({
        name: c.name,
        key: c.key,
        summary: this.promptProfile.collectionSpecs[c.key]?.summary,
      }));
    const topTerms = this.engine.getCollectionCharacteristicTerms(collectionKey, 15);
    const anchors = this.engine.getCollectionRepresentativeAnchors(collectionKey, 3);
    const samples = await this.repo.getSampleItemsForCollection(
      target.id,
      cols.idToKey,
      12,
    );

    const { system, user } = buildCollectionColdStartPrompt({
      collection: target,
      siblingSpecs,
      sampleItems: samples,
      topCentroidTerms: topTerms,
      frameworkDesignLogic: this.promptProfile.frameworkDesignLogic,
    });

    const raw = await requestLLMTextCompletion({
      requester: zoteroHttpRequester,
      config: this.config,
      system,
      user,
      expectJson: true,
    });
    const obj = extractJsonObject(raw);
    return parseColdStartSpecJson(obj, {
      itemCount: target.itemCount,
      anchorItems: anchors,
    });
  }

  async aiDraftFrameworkLogic(): Promise<string> {
    const cols = this.getCollectionsSnapshot().collections;
    const { system, user } = buildFrameworkDraftPrompt({
      collections: cols,
      leafOnly: this.config.leafOnly,
      maxCollections: this.config.maxCollections,
    });
    return requestLLMTextCompletion({
      requester: zoteroHttpRequester,
      config: this.config,
      system,
      user,
      expectJson: false,
    });
  }

  async testConnection(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    return testLLMConnection(zoteroHttpRequester, this.config);
  }

  async rebuildIndex(
    onProgress?: (done: number, total: number) => void,
  ): Promise<void> {
    if (this.indexBuilding) return;
    this.indexBuilding = true;
    this.notifyListeners();

    try {
      const libID = Zotero.Libraries.userLibraryID;
      this.collectionsSnapshot = this.repo.loadCollections(libID);
      const docs = await this.repo.loadLibraryDocumentsForIndex(
        libID,
        this.collectionsSnapshot.idToKey,
        onProgress,
      );
      await this.engine.buildAsync(
        docs,
        this.collectionsSnapshot.collections,
        this.rules,
        {
          leafOnly: this.config.leafOnly,
          chunkSize: 120,
        },
      );
      this.indexReady = true;
      await this.storage.saveBM25Index(this.engine.serialize());
    } finally {
      this.indexBuilding = false;
      this.notifyListeners();
    }
  }

  async ensureIndexReady(): Promise<void> {
    if (this.indexReady) return;
    if (this.indexBuilding) {
      // Wait up to 15 seconds for in-flight build
      for (let i = 0; i < 75 && this.indexBuilding; i++) {
        await new Promise<void>((r) => setTimeout(r, 200));
      }
      if (this.indexReady) return;
    }
    await this.rebuildIndex();
  }

  /**
   * Ultra-fast (~10ms) synchronous BM25 live preview using in-memory metadata of a selected Zotero item.
   * Powers instant right-pane preview when clicking any item before LLM is explicitly invoked.
   */
  previewBM25ForItemSync(zoteroItem: any): RecommendationResult | null {
    if (!this.indexReady || !zoteroItem || !zoteroItem.isRegularItem?.()) {
      return null;
    }
    const cols = this.getCollectionsSnapshot();
    const getField = (name: string): string => {
      try {
        return String(zoteroItem.getField(name, false, true) ?? "").trim();
      } catch {
        return "";
      }
    };
    const tags: string[] = [];
    try {
      for (const t of zoteroItem.getTags?.() ?? []) {
        if (t?.tag) tags.push(String(t.tag));
      }
    } catch {
      // ignore
    }
    const collectionKeys: string[] = [];
    try {
      for (const cid of zoteroItem.getCollections?.() ?? []) {
        const k = cols.idToKey.get(Number(cid));
        if (k) collectionKeys.push(k);
      }
    } catch {
      // ignore
    }

    const doc = {
      id: Number(zoteroItem.id),
      key: String(zoteroItem.key),
      libraryID: Number(zoteroItem.libraryID ?? Zotero.Libraries.userLibraryID),
      itemType: String(zoteroItem.itemType ?? "document"),
      title: getField("title"),
      abstractNote: getField("abstractNote"),
      tags,
      creators: [],
      publicationTitle:
        getField("publicationTitle") || getField("websiteTitle") || getField("blogTitle"),
      date: getField("date"),
      doi: getField("DOI") || undefined,
      url: getField("url") || undefined,
      notesExcerpt: "",
      fulltextExcerpt: "",
      collectionKeys,
      dateModified: String(zoteroItem.dateModified ?? ""),
    };

    const bm25 = this.engine.query(doc, {
      topK: this.config.topKCandidates,
      excludeItemKey: doc.key,
    });

    return evaluateRecommendation({
      item: doc,
      bm25,
      llm: null,
      collectionsByKey: cols.byKey,
      config: this.config,
      allowAutoFile: false,
    });
  }

  /**
   * Quick single-collection add directly from the right Item Pane (+ 加入).
   */
  async addSingleCollection(
    itemID: number,
    itemKey: string,
    collectionKey: string,
  ): Promise<UndoRecord | null> {
    return this.applyUserSelection({
      itemID,
      itemKey,
      selectedKeys: [collectionKey],
      mode: "append",
      source: "manual-apply",
    });
  }

  /**
   * Quick single-collection remove directly from the right Item Pane (× 移出).
   */
  async removeSingleCollection(
    itemID: number,
    itemKey: string,
    collectionKey: string,
  ): Promise<UndoRecord | null> {
    const cols = this.getCollectionsSnapshot();
    const item = await Zotero.Items.getAsync(itemID);
    if (!item || !item.isRegularItem?.() || item.deleted) return null;

    const currentIDs: number[] = item.getCollections?.() ?? [];
    const remainingKeys = currentIDs
      .map((cid) => cols.idToKey.get(Number(cid)))
      .filter((k): k is string => Boolean(k) && k !== collectionKey);

    const cidToRemove = cols.keyToId.get(collectionKey);
    if (cidToRemove === undefined) return null;

    // Perform targeted removal via repository's transaction safety
    const undo = await this.repo.removeSingleCollection({
      itemID,
      collectionKey,
      collections: cols,
    });
    if (undo) {
      this.watcher.markManuallyTouched(itemID);
      this.undoLog.unshift(undo);
      await this.storage.saveUndoLog(this.undoLog);

      const updatedDoc = await this.repo.getItemDocumentById(itemID, cols.idToKey, {
        includeFulltext: false,
        includeNotes: false,
      });
      if (updatedDoc) {
        updatedDoc.collectionKeys = remainingKeys;
        this.engine.upsertItem(updatedDoc);
        this.scheduleIndexPersist();
      }
      this.notifyListeners(itemKey);
    }
    return undo;
  }

  async recommendItem(
    itemID: number,
    options: {
      allowAutoFile: boolean;
      forceBM25Only?: boolean;
      waitForFulltext?: boolean;
    },
  ): Promise<RecommendationResult | null> {
    await this.ensureIndexReady();
    const cols = this.getCollectionsSnapshot();
    const doc = await this.repo.getItemDocumentById(itemID, cols.idToKey, {
      includeFulltext: true,
      includeNotes: true,
      triggerIndexingIfMissing: Boolean(options.waitForFulltext),
      fulltextMaxChars: this.config.fulltextMaxChars,
    });

    if (!doc) return null;

    // 1) Dual-channel BM25 retrieval
    const bm25 = this.engine.query(doc, {
      topK: this.config.topKCandidates,
      excludeItemKey: doc.key,
    });

    // 2) Optional LLM reranking & disambiguation
    let llmRec: LLMRecommendation | null = null;
    let llmError: string | undefined;

    const llmConfigured =
      !options.forceBM25Only &&
      Boolean(this.config.llmBaseUrl.trim()) &&
      Boolean(this.config.llmModel.trim()) &&
      (this.config.llmPreset === "ollama" || Boolean(this.config.llmApiKey.trim()));

    if (llmConfigured && bm25.candidates.length > 0) {
      const targetCollections = this.engine.getTargetCollections();
      const validKeys = new Set(targetCollections.map((c) => c.key));
      const prompt = buildLLMPrompt({
        item: doc,
        candidates: bm25.candidates,
        allTargetCollections: targetCollections,
        rules: this.rules,
        promptProfile: this.promptProfile,
        config: this.config,
      });

      try {
        llmRec = await requestLLMRecommendation({
          requester: zoteroHttpRequester,
          config: this.config,
          prompt,
          validKeys,
        });
      } catch (err) {
        llmError = err instanceof Error ? err.message : String(err);
        Zotero.debug(`[SmartCollections] LLM failed, falling back to BM25: ${llmError}`);
      }
    }

    // 3) Evaluate 3-tier confidence gate
    const result = evaluateRecommendation({
      item: doc,
      bm25,
      llm: llmRec,
      collectionsByKey: cols.byKey,
      config: this.config,
      allowAutoFile: options.allowAutoFile,
      errorMessage: llmError,
    });

    // 4) Execute Tier 1 Auto-File if approved
    if (result.tier === "auto-filed" && result.selected.length > 0) {
      const undo = await this.repo.applyCollections({
        itemID: doc.id,
        targetCollectionKeys: result.selected.map((s) => s.key),
        collections: cols,
        mode: "append",
        removeNonLeafKeys: this.config.removeNonLeafOnAutoFile,
        addTag: this.config.autoFileTag || undefined,
        source: "auto-filed",
      });

      if (undo) {
        result.applied = true;
        result.appliedAt = undo.timestamp;
        this.undoLog.unshift(undo);
        await this.storage.saveUndoLog(this.undoLog);

        // Update BM25 index incrementally with new filing
        doc.collectionKeys = Array.from(
          new Set([...doc.collectionKeys, ...undo.addedCollectionKeys]),
        ).filter((k) => !undo.removedCollectionKeys.includes(k));
        this.engine.upsertItem(doc);
        this.scheduleIndexPersist();

        const names = result.selected.map((s) => s.name).join(" + ");
        this.showToast(
          "Smart Collections · 自动归档完成",
          `《${doc.title.slice(0, 48)}》→ ${names}`,
        );
      }
    }

    this.recommendations[doc.key] = result;
    await this.storage.saveRecommendations(this.recommendations);
    this.notifyListeners(doc.key);
    return result;
  }

  async applyUserSelection(params: {
    itemID: number;
    itemKey: string;
    selectedKeys: string[];
    mode: "append" | "replace";
    source: "manual-apply" | "batch-apply";
    addSuggestedTags?: string[];
  }): Promise<UndoRecord | null> {
    const cols = this.getCollectionsSnapshot();
    const undo = await this.repo.applyCollections({
      itemID: params.itemID,
      targetCollectionKeys: params.selectedKeys,
      collections: cols,
      mode: params.mode,
      removeNonLeafKeys: this.config.removeNonLeafOnAutoFile,
      source: params.source,
    });

    if (undo) {
      this.watcher.markManuallyTouched(params.itemID);
      this.undoLog.unshift(undo);
      await this.storage.saveUndoLog(this.undoLog);

      const rec = this.recommendations[params.itemKey];
      if (rec) {
        rec.applied = true;
        rec.appliedAt = undo.timestamp;
        await this.storage.saveRecommendations(this.recommendations);
      }

      // Incrementally refresh item in BM25 index
      const updatedDoc = await this.repo.getItemDocumentById(
        params.itemID,
        cols.idToKey,
        { includeFulltext: false, includeNotes: false },
      );
      if (updatedDoc) {
        this.engine.upsertItem(updatedDoc);
        this.scheduleIndexPersist();
      }

      this.notifyListeners(params.itemKey);
    }

    return undo;
  }

  /**
   * High-throughput batch apply with per-item progress callbacks.
   * Avoids O(N * M) repeated profile rebuilds and repeated JSON writes during bulk application:
   * rebuilds BM25 collection profiles and persists undo/cache files ONCE at the end.
   */
  async applyBatchSelections(
    entries: Array<{
      itemID: number;
      itemKey: string;
      itemTitle: string;
      selectedKeys: string[];
    }>,
    options: {
      mode: "append" | "replace";
      chunkSize?: number;
      onItemState?: (
        itemKey: string,
        state: "writing" | "applied" | "skipped" | "failed",
        detail?: string,
      ) => void;
      onProgress?: (progress: {
        done: number;
        total: number;
        applied: number;
        skipped: number;
        failed: number;
        currentTitle: string;
        elapsedMs: number;
      }) => void;
    },
  ): Promise<{
    applied: number;
    skipped: number;
    failed: number;
    elapsedMs: number;
    appliedKeys: Set<string>;
  }> {
    const start = Date.now();
    const cols = this.getCollectionsSnapshot();
    const total = entries.length;
    const chunkSize = Math.max(1, Math.min(options.chunkSize ?? 8, 20));
    let done = 0;
    let applied = 0;
    let skipped = 0;
    let failed = 0;
    const appliedKeys = new Set<string>();
    const newUndos: UndoRecord[] = [];

    for (let offset = 0; offset < total; offset += chunkSize) {
      const chunk = entries.slice(offset, offset + chunkSize);
      for (const entry of chunk) {
        options.onItemState?.(entry.itemKey, "writing");
      }

      // Yield a frame so "写入中..." paints before the SQLite transaction runs
      await new Promise<void>((r) => setTimeout(r, 0));

      const chunkResults: Array<{
        entry: (typeof chunk)[number];
        undo: UndoRecord | null;
        error?: string;
      }> = [];

      const runChunkItems = async (insideTx: boolean): Promise<void> => {
        for (const entry of chunk) {
          try {
            const undo = await this.repo.applyCollections({
              itemID: entry.itemID,
              targetCollectionKeys: entry.selectedKeys,
              collections: cols,
              mode: options.mode,
              removeNonLeafKeys: this.config.removeNonLeafOnAutoFile,
              source: "batch-apply",
              insideTransaction: insideTx,
            });
            chunkResults.push({ entry, undo });
          } catch (err) {
            chunkResults.push({
              entry,
              undo: null,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      };

      // Batch chunk inside a single SQLite transaction (5-10x fewer fsync commits than per-item saveTx)
      if (typeof Zotero.DB?.executeTransaction === "function") {
        await Zotero.DB.executeTransaction(async () => {
          await runChunkItems(true);
        });
      } else {
        await runChunkItems(false);
      }

      for (const res of chunkResults) {
        done++;
        const { entry, undo, error } = res;
        if (error) {
          failed++;
          options.onItemState?.(entry.itemKey, "failed", error);
        } else if (undo) {
          applied++;
          appliedKeys.add(entry.itemKey);
          newUndos.push(undo);
          this.watcher.markManuallyTouched(entry.itemID);

          const rec = this.recommendations[entry.itemKey];
          if (rec) {
            rec.applied = true;
            rec.appliedAt = undo.timestamp;
          }

          const updatedDoc = await this.repo.getItemDocumentById(
            entry.itemID,
            cols.idToKey,
            { includeFulltext: false, includeNotes: false },
          );
          if (updatedDoc) {
            this.engine.upsertItem(updatedDoc, { skipProfileRebuild: true });
          }
          options.onItemState?.(
            entry.itemKey,
            "applied",
            `+${undo.addedCollectionKeys.length}${
              undo.removedCollectionKeys.length > 0
                ? ` / -${undo.removedCollectionKeys.length}`
                : ""
            }`,
          );
        } else {
          skipped++;
          options.onItemState?.(entry.itemKey, "skipped", "已在目标目录");
        }

        options.onProgress?.({
          done,
          total,
          applied,
          skipped,
          failed,
          currentTitle: entry.itemTitle || entry.itemKey,
          elapsedMs: Date.now() - start,
        });
      }
    }

    // Single post-batch consolidation: rebuild BM25 profiles & persist once
    if (newUndos.length > 0) {
      this.undoLog.unshift(...newUndos.reverse());
      this.engine.rebuildCollectionProfiles();
      await Promise.all([
        this.storage.saveUndoLog(this.undoLog),
        this.storage.saveRecommendations(this.recommendations),
      ]);
      this.scheduleIndexPersist();
      this.notifyListeners();
    }

    return {
      applied,
      skipped,
      failed,
      elapsedMs: Date.now() - start,
      appliedKeys,
    };
  }

  async undoByRecordId(recordId: string): Promise<boolean> {
    const idx = this.undoLog.findIndex((r) => r.id === recordId && !r.undone);
    if (idx === -1) return false;
    const record = this.undoLog[idx]!;
    const cols = this.getCollectionsSnapshot();
    const ok = await this.repo.undoRecord(record, cols);
    if (ok) {
      record.undone = true;
      await this.storage.saveUndoLog(this.undoLog);

      const rec = this.recommendations[record.itemKey];
      if (rec) {
        rec.applied = false;
        await this.storage.saveRecommendations(this.recommendations);
      }
      await this.handleIndexItemChange(record.itemID, false);
      this.notifyListeners(record.itemKey);
    }
    return ok;
  }

  async runBatchRecommend(
    itemIDs: number[],
    options: {
      allowAutoFile: boolean;
      forceBM25Only?: boolean;
      concurrency?: number;
      control: BatchRunControl;
      onItemStart?: (itemID: number) => void;
      onItemError?: (itemID: number, message: string) => void;
      onProgress?: (progress: BatchProgress, latest: RecommendationResult | null) => void;
    },
  ): Promise<RecommendationResult[]> {
    await this.ensureIndexReady();
    const results: RecommendationResult[] = [];
    const progress: BatchProgress = {
      done: 0,
      total: itemIDs.length,
      currentTitle: "",
      autoFiled: 0,
      needsReview: 0,
      offline: 0,
      failed: 0,
    };

    const concurrency = Math.max(
      1,
      Math.min(options.concurrency ?? this.config.batchConcurrency, 10),
    );
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (!options.control.cancelled) {
        const myIndex = cursor++;
        if (myIndex >= itemIDs.length) return;
        const itemID = itemIDs[myIndex]!;

        options.onItemStart?.(itemID);
        let res: RecommendationResult | null = null;
        try {
          res = await this.recommendItem(itemID, {
            allowAutoFile: options.allowAutoFile,
            forceBM25Only: options.forceBM25Only,
            waitForFulltext: false,
          });
          if (res) {
            results.push(res);
            if (res.tier === "auto-filed" && res.applied) progress.autoFiled++;
            else if (res.tier === "bm25-offline") progress.offline++;
            else progress.needsReview++;
            progress.currentTitle = res.itemTitle;
          }
        } catch (err) {
          progress.failed++;
          options.onItemError?.(
            itemID,
            err instanceof Error ? err.message : String(err),
          );
        } finally {
          progress.done++;
          options.onProgress?.({ ...progress }, res);
        }
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < Math.min(concurrency, itemIDs.length); i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return results;
  }

  private async handleIndexItemChange(itemID: number, deleted: boolean): Promise<void> {
    if (!this.indexReady) return;
    const cols = this.getCollectionsSnapshot();
    if (deleted) {
      // Lookup key from cache if possible; otherwise harmless no-op until next rebuild
      for (const rec of Object.values(this.recommendations)) {
        if (rec.itemID === itemID) {
          this.engine.removeItem(rec.itemKey);
          delete this.recommendations[rec.itemKey];
          this.scheduleIndexPersist();
          break;
        }
      }
      return;
    }

    const doc = await this.repo.getItemDocumentById(itemID, cols.idToKey, {
      includeFulltext: false,
      includeNotes: false,
    });
    if (doc) {
      this.engine.upsertItem(doc);
      this.scheduleIndexPersist();
    }
  }

  private async refreshCollectionsTree(): Promise<void> {
    const libID = Zotero.Libraries.userLibraryID;
    this.collectionsSnapshot = this.repo.loadCollections(libID);
    if (this.indexReady) {
      this.engine.updateCollections(
        this.collectionsSnapshot.collections,
        this.config.leafOnly,
      );
      this.scheduleIndexPersist();
    }
    // Prune stale recommendations pointing to deleted collections
    let pruned = false;
    for (const rec of Object.values(this.recommendations)) {
      const before = rec.selected.length;
      rec.selected = rec.selected.filter((s) => this.collectionsSnapshot!.byKey.has(s.key));
      if (rec.selected.length !== before) pruned = true;
    }
    if (pruned) {
      await this.storage.saveRecommendations(this.recommendations);
    }
    this.notifyListeners();
  }

  private scheduleIndexPersist(): void {
    if (this.indexSaveTimer) clearTimeout(this.indexSaveTimer);
    this.indexSaveTimer = setTimeout(() => {
      this.indexSaveTimer = null;
      if (this.indexReady) {
        void this.storage.saveBM25Index(this.engine.serialize()).catch(() => {});
      }
    }, 3000);
  }

  showToast(title: string, body: string): void {
    try {
      const pw = new Zotero.ProgressWindow({ closeOnClick: true });
      pw.changeHeadline(title);
      pw.addDescription(body);
      pw.show();
      pw.startCloseTimer(4500);
    } catch {
      Zotero.debug(`[SmartCollections] ${title}: ${body}`);
    }
  }

  getRootURI(): string {
    return this.rootURI;
  }
}
