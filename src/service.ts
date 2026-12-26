import { DualChannelBM25Engine } from "./core/bm25-engine.ts";
import { evaluateRecommendation } from "./core/decision-gate.ts";
import {
  buildLLMPrompt,
  extractJsonObject,
  requestLLMRecommendation,
  requestLLMTextCompletion,
  requestStandaloneValueAuditV2,
  testLLMConnection,
  type PromptPayload,
} from "./core/llm-client.ts";
import {
  runLongDocSegmentedAgentAudit,
  shouldUseLongDocPipeline,
} from "./core/long-doc-agent.ts";
import {
  buildCollectionColdStartPrompt,
  buildFrameworkDraftPrompt,
  buildOfflineColdStartSpec,
  createDefaultPromptProfile,
  importMarkdownIntoProfile,
  isCollectionSpecDrifted,
  isCollectionSpecPopulated,
  normalizePromptProfile,
  normalizeValueRubric,
  parseColdStartSpecJson,
  parseValueTierFromTags,
  promptProfileToRuleSet,
} from "./core/prompt-manager.ts";
import {
  extractAllArxivIds,
  extractArxivIdWithVersion,
  titleTokenSimilarity,
} from "./core/tokenizer.ts";
import {
  computeEvidenceInputHash,
  deriveReadingDecision,
  EXTRACTOR_VERSION,
  fnv1aHex,
  PROMPT_VERSION,
  RUBRIC_VERSION,
  type ValueEvidence,
  type ValueReadingDecision,
  type ValueRelationEdge,
  type ValueRelationSummary,
  type ValueSnapshotV2,
  type ValueSourceClass,
  type ValueTarget,
  type ValueViewModel,
} from "./core/value-v2.ts";
import type {
  CollectionSpec,
  ItemDocument,
  LLMRecommendation,
  PluginConfig,
  PromptProfile,
  RecommendationResult,
  TaxonomyRuleSet,
  UndoRecord,
  ValueTier,
} from "./core/types.ts";
import {
  mergePromptProfiles,
  type SyncEnvelope,
} from "./core/sync-merge.ts";
import { ZoteroCloudNoteSync } from "./zotero/cloud-sync.ts";
import {
  buildStructuredValueEvidence,
  splitPlainTextIntoSections,
} from "./zotero/extractor.ts";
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
  private valueSnapshotsV2 = new Map<string, ValueSnapshotV2>();
  private valueRelations = new Map<string, ValueRelationSummary>();
  private valueRequestSeq = new Map<string, number>();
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
    this.valueSnapshotsV2 = await this.storage.loadAllValueSnapshotsV2(
      Zotero.Libraries.userLibraryID,
    );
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
      const autoValTier =
        this.config.autoApplyValueTag && result.valueAssessment
          ? result.valueAssessment.tier
          : undefined;
      const undo = await this.repo.applyCollections({
        itemID: doc.id,
        targetCollectionKeys: result.selected.map((s) => s.key),
        collections: cols,
        mode: "append",
        removeNonLeafKeys: this.config.removeNonLeafOnAutoFile,
        addTag: this.config.autoFileTag || undefined,
        valueTier: autoValTier,
        valueTagPrefix: this.config.valueTagPrefix,
        source: "auto-filed",
      });

      if (undo) {
        result.applied = true;
        result.appliedAt = undo.timestamp;
        if (autoValTier) {
          result.appliedValueTier = autoValTier;
        }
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
          `《${doc.title.slice(0, 44)}》→ ${names}`,
        );
      }
    }

    this.recommendations[doc.key] = result;
    await this.storage.saveRecommendations(this.recommendations);
    this.notifyListeners(doc.key);
    return result;
  }

  getValueSnapshotV2(itemKey: string): ValueSnapshotV2 | null {
    return this.valueSnapshotsV2.get(itemKey) ?? null;
  }

  /**
   * Single Source of Truth ViewModel for UI consumers (Item Pane header, card, batch dialog).
   * Eliminates collapsed-vs-expanded tier mismatch by keeping model assessment & manual tag distinct.
   */
  getValueViewModel(zoteroItem: any): ValueViewModel {
    if (!zoteroItem) return { stale: false };
    const itemKey = String(zoteroItem.key ?? "");
    const snapshot = this.valueSnapshotsV2.get(itemKey);
    const relation = this.valueRelations.get(itemKey);
    const rec = this.recommendations[itemKey];
    const hint = rec?.valueHint;

    const tags: string[] = (zoteroItem.getTags?.() ?? [])
      .map((t: any) => String(t?.tag ?? ""))
      .filter(Boolean);
    const manualTier = parseValueTierFromTags(tags, this.config.valueTagPrefix);

    const stale = Boolean(
      snapshot &&
        (snapshot.extractorVersion !== EXTRACTOR_VERSION ||
          snapshot.rubricVersion !== RUBRIC_VERSION ||
          snapshot.promptVersion !== PROMPT_VERSION),
    );

    const decision =
      snapshot || relation || hint
        ? deriveReadingDecision({ snapshot, relation, hint })
        : undefined;

    return {
      snapshot,
      relation,
      decision,
      hint,
      manualTier,
      stale,
    };
  }

  /**
   * Independent Library Relation Resolver (NEVER influences intrinsic value score!).
   * Separates deterministic identity checks (own DOI / own arXiv ID + version) from BM25 candidate clues.
   */
  resolveLibraryRelations(
    doc: ItemDocument,
    source?: ValueSourceClass | null,
  ): ValueRelationSummary {
    const libID = doc.libraryID || Zotero.Libraries.userLibraryID;
    const now = new Date().toISOString();
    const indexVersion = this.engine.stats.builtAt || "live";

    if (!this.indexReady) {
      return {
        scope: `library:${libID}`,
        scannedAt: now,
        indexVersion,
        search: "not_run",
        uniqueInScope: null,
        edges: [],
      };
    }

    const ownDoi = doc.doi?.trim().toLowerCase() || null;
    const ownArxiv =
      extractArxivIdWithVersion(doc.url) ??
      extractArxivIdWithVersion(doc.doi) ??
      extractArxivIdWithVersion(doc.title);

    const citedArxivInTarget = new Set(
      extractAllArxivIds(`${doc.abstractNote}\n${doc.fulltextExcerpt}`),
    );

    const isLikelyChineseRetellingTitle = (t: string): boolean =>
      /(?:解读|精读|详解|导读|翻译|综述|速览|笔记|太强了|重磅|来了|刷屏|深度解析)/.test(t);
    const isLikelyPrimaryUrl = (u: string): boolean =>
      /(?:arxiv\.org|openreview\.net|aclanthology\.org|proceedings\.|github\.com|huggingface\.co\/papers)/i.test(
        u,
      );

    const similar = this.engine.findSimilarItems(doc, 8, doc.key);
    const edges: ValueRelationEdge[] = [];

    for (const cand of similar) {
      let candUrl = "";
      let candDoi = "";
      let candAbs = "";
      try {
        const zItem = Zotero.Items.getByLibraryAndKey(libID, cand.itemKey);
        if (zItem) {
          candUrl = String(zItem.getField?.("url", false, true) ?? "").trim();
          candDoi = String(zItem.getField?.("DOI", false, true) ?? "").trim().toLowerCase();
          candAbs = String(zItem.getField?.("abstractNote", false, true) ?? "").trim();
        }
      } catch {
        // ignore
      }

      const candOwnArxiv =
        extractArxivIdWithVersion(candUrl) ??
        extractArxivIdWithVersion(candDoi) ??
        extractArxivIdWithVersion(cand.title);
      const candCitedArxiv = new Set(extractAllArxivIds(`${candUrl}\n${candAbs}\n${cand.title}`));
      const titleSim = titleTokenSimilarity(doc.title, cand.title);

      const ref = {
        libraryID: libID,
        itemKey: cand.itemKey,
        title: cand.title,
        year: cand.year,
      };

      // 1) Deterministic DOI or own arXiv ID match
      if (ownDoi && candDoi && ownDoi === candDoi) {
        edges.push({
          to: ref,
          claim: "同一 DOI 文献记录",
          reason: `自有 DOI 相同（${ownDoi}）`,
          locators: ["DOI", "DOI"],
          kind: "same_work",
          check: "id_verified",
        });
        continue;
      }

      if (ownArxiv && candOwnArxiv && ownArxiv.id === candOwnArxiv.id) {
        const newerCand =
          candOwnArxiv.version !== null &&
          (ownArxiv.version === null || candOwnArxiv.version > ownArxiv.version);
        edges.push({
          to: ref,
          claim: newerCand ? "同篇论文更新版本" : "同一 arXiv 作品记录",
          reason: newerCand
            ? `同 arXiv:${ownArxiv.id}，对方版本 v${candOwnArxiv.version} 更新`
            : `同 arXiv:${ownArxiv.id}`,
          locators: ["arXiv ID", "arXiv ID"],
          kind: newerCand ? "superseded_by" : "same_work",
          check: "id_verified",
        });
        continue;
      }

      // 2) Primary vs Derivative Retelling direction (Primary ALWAYS dominates retelling!)
      const targetIsPrimary =
        source?.origin === "primary" ||
        Boolean(ownArxiv) ||
        Boolean(ownDoi) ||
        isLikelyPrimaryUrl(doc.url ?? "");
      const targetIsRetelling =
        source?.genre === "retelling" ||
        (source?.origin === "secondary" && isLikelyChineseRetellingTitle(doc.title));

      if (targetIsPrimary && ownArxiv && candCitedArxiv.has(ownArxiv.id) && !candOwnArxiv) {
        edges.push({
          to: ref,
          claim: "对方引用/解读本篇原始论文",
          reason: `对方摘要或链接指向本篇 arXiv:${ownArxiv.id}`,
          locators: ["arXiv ID", "Abstract/URL"],
          kind: "primary_over_derivative",
          check: "id_verified",
        });
        continue;
      }

      if (targetIsRetelling && candOwnArxiv && citedArxivInTarget.has(candOwnArxiv.id)) {
        edges.push({
          to: ref,
          claim: "对方为本篇转述对应的原始论文",
          reason: `本篇内容指向库内原论文 arXiv:${candOwnArxiv.id}`,
          locators: ["Content", "arXiv ID"],
          kind: "redundant_retelling",
          check: "id_verified",
        });
        continue;
      }

      if (
        targetIsPrimary &&
        !isLikelyPrimaryUrl(candUrl) &&
        isLikelyChineseRetellingTitle(cand.title) &&
        cand.score >= 0.72
      ) {
        edges.push({
          to: ref,
          claim: "疑似同源中文解读（待核实）",
          reason: `标题具中文解读特征且主题高度接近（BM25 相对分 ${cand.score.toFixed(2)}）`,
          locators: ["Title", "Title"],
          kind: "primary_over_derivative",
          check: "candidate",
        });
        continue;
      }

      if (
        targetIsRetelling &&
        (Boolean(candOwnArxiv) || isLikelyPrimaryUrl(candUrl)) &&
        cand.score >= 0.72
      ) {
        edges.push({
          to: ref,
          claim: "疑似对应原始论文（待核实）",
          reason: `库内存在高度相关的一手源链接（BM25 相对分 ${cand.score.toFixed(2)}）`,
          locators: ["Title", "URL"],
          kind: "redundant_retelling",
          check: "candidate",
        });
        continue;
      }

      // 3) High-similarity unresolved candidates (honestly labeled as candidate clues, never claimed as duplicates)
      if (edges.length < 5 && (titleSim >= 0.55 || cand.score >= 0.65)) {
        edges.push({
          to: ref,
          claim: "相关主题文献（候选线索）",
          reason: `BM25 相对匹配 ${cand.score.toFixed(2)}，需人工核实是互补还是重叠`,
          locators: ["BM25", "BM25"],
          kind: "unresolved",
          check: "candidate",
        });
      }
    }

    const hasId = Boolean(ownDoi || ownArxiv);
    const hasVerifiedSame = edges.some(
      (e) =>
        e.check === "id_verified" &&
        (e.kind === "same_work" || e.kind === "superseded_by"),
    );

    const summary: ValueRelationSummary = {
      scope: `library:${libID}`,
      scannedAt: now,
      indexVersion,
      search: hasId ? "complete_id" : "candidates",
      uniqueInScope: hasId ? !hasVerifiedSame : null,
      edges: edges.slice(0, 6),
    };

    if (doc.key && doc.key !== "__FREE_TEXT__") {
      this.valueRelations.set(doc.key, summary);
    }
    return summary;
  }

  /**
   * Learning Value System v2: Strictly Isolated Standalone Deep Value Audit.
   * - Extracts clean, section-sampled ValueEvidence (CSS/mojibake filtered, Appendix preserved).
   * - Sends ONLY target.segments to LLM (zero neighbors, zero old tags, zero collections, zero user notes).
   * - Deterministic verifier checks verbatim quotes & computes final score/tier (or honest `pending`).
   * - Resolves Library Relations independently so derivative retellings NEVER penalize primary sources.
   * - Persists to dedicated `value-v2/<libraryID>/<itemKey>.json` (never overwritten by re-filing).
   * - Protects existing manual tags: `pending` NEVER clears user tags.
   */
  async evaluateItemValue(
    itemID: number,
    options: {
      waitForFulltext?: boolean;
      autoApplyTag?: boolean;
      useLongDocAgent?: boolean;
      maxChunks?: number;
      maxAgentSteps?: number;
      onProgress?: (stageMessage: string) => void;
    } = {},
  ): Promise<{
    snapshot: ValueSnapshotV2;
    relation: ValueRelationSummary;
    decision: ValueReadingDecision;
    result: RecommendationResult;
  } | null> {
    await this.ensureIndexReady();
    const cols = this.getCollectionsSnapshot();
    options.onProgress?.("正在提取干净正文与章节结构...");
    const doc = await this.repo.getItemDocumentById(itemID, cols.idToKey, {
      includeFulltext: true,
      includeNotes: false, // STRICT ISOLATION: never attribute researcher's own notes to source material!
      triggerIndexingIfMissing: Boolean(options.waitForFulltext),
      fulltextMaxChars: Math.max(this.config.fulltextMaxChars, 8400),
    });
    if (!doc) return null;

    const seq = (this.valueRequestSeq.get(doc.key) ?? 0) + 1;
    this.valueRequestSeq.set(doc.key, seq);

    let evidence: ValueEvidence =
      doc.evidence ??
      buildStructuredValueEvidence({
        title: doc.title,
        itemType: doc.itemType,
        creators: doc.creators,
        publicationTitle: doc.publicationTitle,
        date: doc.date,
        url: doc.url,
        doi: doc.doi,
        abstractNote: doc.abstractNote,
        bodySections: splitPlainTextIntoSections(doc.fulltextExcerpt),
        issues: [],
      });

    const rubric = normalizeValueRubric(this.promptProfile.valueRubric);
    const customGuidance = {
      highSignals: rubric.highValueSignals,
      lowSignals: rubric.lowValueSignals,
    };

    const useLongDoc =
      (options.useLongDocAgent ?? true) &&
      shouldUseLongDocPipeline(doc.fullSections);

    let audit;
    let gradeResult;
    let model: string;
    let trace: string[] | undefined;

    if (useLongDoc && doc.fullSections) {
      const longRes = await runLongDocSegmentedAgentAudit({
        requester: zoteroHttpRequester,
        config: this.config,
        title: doc.title || "(untitled)",
        itemType: doc.itemType,
        baseEvidence: evidence,
        fullSections: doc.fullSections,
        customGuidance,
        maxChunks: options.maxChunks ?? 4,
        maxAgentSteps: options.maxAgentSteps ?? 2,
        onProgress: options.onProgress,
      });
      audit = longRes.audit;
      gradeResult = longRes.result;
      model = longRes.model;
      evidence = longRes.assembledEvidence;
      trace = longRes.trace;
    } else {
      options.onProgress?.("正在执行五维原子深度审计...");
      const target: ValueTarget = {
        title: doc.title || "(untitled)",
        itemType: doc.itemType,
        evidence,
      };
      const singleRes = await requestStandaloneValueAuditV2({
        requester: zoteroHttpRequester,
        config: this.config,
        target,
        customGuidance,
      });
      audit = singleRes.audit;
      gradeResult = singleRes.result;
      model = singleRes.model;
    }

    const finalTarget: ValueTarget = {
      title: doc.title || "(untitled)",
      itemType: doc.itemType,
      evidence,
    };

    // Guard against stale async completion overwriting a newer audit request
    if (this.valueRequestSeq.get(doc.key) !== seq) {
      const latestSnap = this.valueSnapshotsV2.get(doc.key);
      if (latestSnap) {
        const rel = this.resolveLibraryRelations(doc, latestSnap.audit?.source);
        return {
          snapshot: latestSnap,
          relation: rel,
          decision: deriveReadingDecision({ snapshot: latestSnap, relation: rel }),
          result: this.recommendations[doc.key] ??
            evaluateRecommendation({
              item: doc,
              bm25: this.engine.query(doc, { topK: this.config.topKCandidates, excludeItemKey: doc.key }),
              llm: null,
              collectionsByKey: cols.byKey,
              config: this.config,
              allowAutoFile: false,
            }),
        };
      }
    }

    const snapshot: ValueSnapshotV2 = {
      v: 2,
      ref: {
        libraryID: doc.libraryID || Zotero.Libraries.userLibraryID,
        itemKey: doc.key,
        title: doc.title,
        year: doc.date.match(/\b(19|20)\d{2}\b/)?.[0],
      },
      inputHash: computeEvidenceInputHash(finalTarget),
      extractorVersion: EXTRACTOR_VERSION,
      rubricVersion: RUBRIC_VERSION,
      promptVersion: PROMPT_VERSION,
      model,
      evaluatedAt: new Date().toISOString(),
      evidence: {
        coverage: evidence.coverage,
        issues: evidence.issues,
        sources: evidence.segments.map((s) => ({
          id: s.id,
          kind: s.kind,
          locator: s.locator,
          digest: fnv1aHex(s.text),
        })),
      },
      audit,
      result: gradeResult,
      ...(trace && trace.length > 0 ? { trace } : {}),
    };

    this.valueSnapshotsV2.set(doc.key, snapshot);
    await this.storage.saveValueSnapshotV2(snapshot);

    // Resolve Library Relations independently (NEVER feeds back into intrinsic score)
    const relation = this.resolveLibraryRelations(doc, audit?.source);
    const decision = deriveReadingDecision({ snapshot, relation });

    // Protect existing manual tags: ONLY auto-tag when state === "rated" and no conflicting manual tag exists
    const existingManualTier = parseValueTierFromTags(doc.tags, this.config.valueTagPrefix);
    const autoTier =
      options.autoApplyTag &&
      gradeResult.state === "rated" &&
      !existingManualTier
        ? gradeResult.tier
        : undefined;

    if (autoTier) {
      const undo = await this.repo.applyValueTag({
        itemID: doc.id,
        tier: autoTier,
        valueTagPrefix: this.config.valueTagPrefix,
      });
      if (undo) {
        this.watcher.markManuallyTouched(doc.id);
        this.undoLog.unshift(undo);
        await this.storage.saveUndoLog(this.undoLog);
      }
    }

    // Build non-destructive view recommendation object for batch dialog compatibility
    const existingRec = this.recommendations[doc.key];
    const compatRec: RecommendationResult = existingRec ??
      evaluateRecommendation({
        item: doc,
        bm25: this.engine.query(doc, { topK: this.config.topKCandidates, excludeItemKey: doc.key }),
        llm: null,
        collectionsByKey: cols.byKey,
        config: this.config,
        allowAutoFile: false,
      });

    this.notifyListeners(doc.key);
    return {
      snapshot,
      relation,
      decision,
      result: compatRec,
    };
  }

  /**
   * Concurrent batch standalone Learning Value Audit v2 for existing items (never touches collections).
   */
  async runBatchValueAssess(
    itemIDs: number[],
    options: {
      concurrency?: number;
      control: BatchRunControl;
      onItemStart?: (itemID: number) => void;
      onItemError?: (itemID: number, message: string) => void;
      onProgress?: (
        progress: BatchProgress,
        latest: RecommendationResult | null,
        snapshot?: ValueSnapshotV2 | null,
      ) => void;
    },
  ): Promise<ValueSnapshotV2[]> {
    await this.ensureIndexReady();
    const snapshots: ValueSnapshotV2[] = [];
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
        let snap: ValueSnapshotV2 | null = null;
        try {
          const assessed = await this.evaluateItemValue(itemID, {
            waitForFulltext: false,
            autoApplyTag: false,
            useLongDocAgent: true,
            maxChunks: 3,
            maxAgentSteps: 1,
          });
          if (assessed) {
            res = assessed.result;
            snap = assessed.snapshot;
            snapshots.push(snap);
            progress.needsReview++;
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
          options.onProgress?.({ ...progress }, res, snap);
        }
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < Math.min(concurrency, itemIDs.length); i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return snapshots;
  }

  /**
   * Apply or clear the mutually exclusive learning-value tag (e.g. val/S-必精读) on a single item.
   */
  async applyItemValueTag(
    itemID: number,
    itemKey: string,
    tier: ValueTier | null,
  ): Promise<UndoRecord | null> {
    const undo = await this.repo.applyValueTag({
      itemID,
      tier,
      valueTagPrefix: this.config.valueTagPrefix,
    });
    if (undo) {
      this.watcher.markManuallyTouched(itemID);
      this.undoLog.unshift(undo);
      await this.storage.saveUndoLog(this.undoLog);
    }
    const rec = this.recommendations[itemKey];
    if (rec) {
      rec.appliedValueTier = tier;
      await this.storage.saveRecommendations(this.recommendations);
    }
    this.notifyListeners(itemKey);
    return undo;
  }

  /**
   * Build an in-memory virtual ItemDocument from arbitrary pasted text / description / notes
   * so the exact same dual-channel BM25 + LLM pipeline can classify & assess it without creating an item first.
   */
  buildVirtualFreeTextDocument(input: {
    title?: string;
    content: string;
    url?: string;
  }): ItemDocument {
    const rawContent = input.content.trim();
    const lines = rawContent
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const derivedTitle =
      input.title?.trim() ||
      (lines.length > 1 && lines[0]!.length <= 140 ? lines[0]! : rawContent.slice(0, 100));
    const urlMatch = !input.url
      ? rawContent.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/i)?.[0]
      : input.url.trim();

    return {
      id: 0,
      key: "__FREE_TEXT__",
      libraryID: Zotero.Libraries.userLibraryID,
      itemType: urlMatch ? "webpage" : "document",
      title: derivedTitle,
      abstractNote: rawContent.slice(0, 2400),
      tags: [],
      creators: [],
      publicationTitle: "",
      date: "",
      url: urlMatch || undefined,
      notesExcerpt: "",
      fulltextExcerpt: rawContent.length > 2400 ? rawContent.slice(0, 5000) : "",
      collectionKeys: [],
      dateModified: new Date().toISOString(),
    };
  }

  /**
   * Instant (~15ms) offline BM25 routing & closest-paper lookup for arbitrary free-text description.
   */
  async queryFreeTextBM25(input: {
    title?: string;
    content: string;
    url?: string;
  }): Promise<RecommendationResult> {
    await this.ensureIndexReady();
    const cols = this.getCollectionsSnapshot();
    const doc = this.buildVirtualFreeTextDocument(input);
    const bm25 = this.engine.query(doc, {
      topK: this.config.topKCandidates,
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
   * Precision BM25 + LLM routing & isolated Learning Value v2 Audit for arbitrary free-text description.
   */
  async queryFreeTextLLM(input: {
    title?: string;
    content: string;
    url?: string;
  }): Promise<{
    recommendation: RecommendationResult;
    valueSnapshot: ValueSnapshotV2 | null;
    relation: ValueRelationSummary;
    decision: ValueReadingDecision;
    valueError?: string;
  }> {
    await this.ensureIndexReady();
    const cols = this.getCollectionsSnapshot();
    const doc = this.buildVirtualFreeTextDocument(input);
    const rawContent = input.content.trim();
    const bodySections =
      rawContent.length >= 220 ? splitPlainTextIntoSections(rawContent) : [];
    const evidence = buildStructuredValueEvidence({
      title: doc.title,
      itemType: doc.itemType,
      creators: [],
      publicationTitle: "",
      date: "",
      url: doc.url,
      abstractNote: rawContent.length < 220 ? rawContent : "",
      bodySections,
      issues: [],
      bodyBudgetChars: 8400,
    });
    doc.evidence = evidence;

    const bm25 = this.engine.query(doc, {
      topK: this.config.topKCandidates,
    });

    const llmConfigured =
      Boolean(this.config.llmBaseUrl.trim()) &&
      Boolean(this.config.llmModel.trim()) &&
      (this.config.llmPreset === "ollama" || Boolean(this.config.llmApiKey.trim()));

    let llmRec: LLMRecommendation | null = null;
    let llmError: string | undefined;
    let valueSnapshot: ValueSnapshotV2 | null = null;
    let valueError: string | undefined;

    if (!llmConfigured) {
      llmError = "未配置 LLM API Key / Endpoint，当前仅返回本地 BM25 召回结果";
    } else {
      const targetCollections = this.engine.getTargetCollections();
      const validKeys = new Set(targetCollections.map((c) => c.key));
      const prompt = buildLLMPrompt({
        item: doc,
        candidates: bm25.candidates,
        allTargetCollections: targetCollections,
        rules: this.rules,
        promptProfile: this.promptProfile,
        config: { ...this.config, enableValueAssessment: false },
      });

      const target: ValueTarget = {
        title: doc.title || "(untitled)",
        itemType: doc.itemType,
        evidence,
      };
      const rubric = normalizeValueRubric(this.promptProfile.valueRubric);

      // Run collection routing and strictly isolated v2 value audit in parallel!
      const [clsOutcome, valOutcome] = await Promise.allSettled([
        bm25.candidates.length > 0
          ? requestLLMRecommendation({
              requester: zoteroHttpRequester,
              config: this.config,
              prompt,
              validKeys,
            })
          : Promise.resolve(null),
        this.config.enableValueAssessment
          ? requestStandaloneValueAuditV2({
              requester: zoteroHttpRequester,
              config: this.config,
              target,
              customGuidance: {
                highSignals: rubric.highValueSignals,
                lowSignals: rubric.lowValueSignals,
              },
            })
          : Promise.resolve(null),
      ]);

      if (clsOutcome.status === "fulfilled") {
        llmRec = clsOutcome.value;
      } else {
        llmError =
          clsOutcome.reason instanceof Error
            ? clsOutcome.reason.message
            : String(clsOutcome.reason);
      }

      if (valOutcome.status === "fulfilled" && valOutcome.value) {
        valueSnapshot = {
          v: 2,
          ref: {
            libraryID: Zotero.Libraries.userLibraryID,
            itemKey: "__FREE_TEXT__",
            title: doc.title,
          },
          inputHash: computeEvidenceInputHash(target),
          extractorVersion: EXTRACTOR_VERSION,
          rubricVersion: RUBRIC_VERSION,
          promptVersion: PROMPT_VERSION,
          model: valOutcome.value.model,
          evaluatedAt: new Date().toISOString(),
          evidence: {
            coverage: evidence.coverage,
            issues: evidence.issues,
            sources: evidence.segments.map((s) => ({
              id: s.id,
              kind: s.kind,
              locator: s.locator,
              digest: fnv1aHex(s.text),
            })),
          },
          audit: valOutcome.value.audit,
          result: valOutcome.value.result,
        };
      } else if (valOutcome.status === "rejected") {
        valueError =
          valOutcome.reason instanceof Error
            ? valOutcome.reason.message
            : String(valOutcome.reason);
      }
    }

    const recommendation = evaluateRecommendation({
      item: doc,
      bm25,
      llm: llmRec,
      collectionsByKey: cols.byKey,
      config: this.config,
      allowAutoFile: false,
      errorMessage: llmError,
    });
    const relation = this.resolveLibraryRelations(doc, valueSnapshot?.audit?.source);
    const decision = deriveReadingDecision({
      snapshot: valueSnapshot,
      relation,
      hint: recommendation.valueHint,
    });

    return {
      recommendation,
      valueSnapshot,
      relation,
      decision,
      valueError,
    };
  }

  async saveValueSnapshotForCreatedItem(
    itemKey: string,
    itemTitle: string,
    snapshot: ValueSnapshotV2,
  ): Promise<void> {
    const bound: ValueSnapshotV2 = {
      ...snapshot,
      ref: {
        ...snapshot.ref,
        itemKey,
        title: itemTitle,
      },
    };
    this.valueSnapshotsV2.set(itemKey, bound);
    await this.storage.saveValueSnapshotV2(bound);
    this.notifyListeners(itemKey);
  }

  /**
   * Save a free-text triage entry as a new Zotero item filed into selected collections (and optional value tag).
   */
  async createItemFromFreeText(params: {
    title: string;
    content: string;
    url?: string;
    collectionKeys: string[];
    valueTier?: ValueTier | null;
    recommendation?: RecommendationResult | null;
  }): Promise<{ itemID: number; itemKey: string; title: string }> {
    const libID = Zotero.Libraries.userLibraryID;
    const cols = this.getCollectionsSnapshot();
    const created = await this.repo.createItemFromFreeText({
      libraryID: libID,
      title: params.title,
      content: params.content,
      url: params.url,
      collectionKeys: params.collectionKeys,
      collections: cols,
      valueTier: params.valueTier,
      valueTagPrefix: this.config.valueTagPrefix,
    });

    if (params.recommendation) {
      this.recommendations[created.itemKey] = {
        ...params.recommendation,
        itemID: created.itemID,
        itemKey: created.itemKey,
        itemTitle: created.title,
        applied: params.collectionKeys.length > 0,
        appliedAt: new Date().toISOString(),
        appliedValueTier: params.valueTier ?? null,
      };
      await this.storage.saveRecommendations(this.recommendations);
    }

    const updatedDoc = await this.repo.getItemDocumentById(
      created.itemID,
      cols.idToKey,
      { includeFulltext: false, includeNotes: false },
    );
    if (updatedDoc) {
      this.engine.upsertItem(updatedDoc);
      this.scheduleIndexPersist();
    }

    this.notifyListeners(created.itemKey);
    return created;
  }

  /**
   * Focus and select a collection in the main Zotero window.
   */
  navigateToCollection(collectionKey: string): boolean {
    try {
      const cols = this.getCollectionsSnapshot();
      const cid = cols.keyToId.get(collectionKey);
      if (cid === undefined) return false;
      const win = Zotero.getMainWindow?.();
      const pane = win?.ZoteroPane;
      if (!pane) return false;
      const rowKey = `C${cid}`;
      if (typeof pane.collectionsView?.selectKey === "function") {
        pane.collectionsView.selectKey(rowKey);
        win?.focus?.();
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  /**
   * Focus and select an item by key in the main Zotero window.
   */
  navigateToItem(itemKey: string): boolean {
    try {
      const libID = Zotero.Libraries.userLibraryID;
      const target = Zotero.Items.getByLibraryAndKey(libID, itemKey);
      if (!target) return false;
      const win = Zotero.getMainWindow?.();
      win?.ZoteroPane?.selectItem?.(target.id);
      win?.focus?.();
      return true;
    } catch {
      // ignore
    }
    return false;
  }

  async applyUserSelection(params: {
    itemID: number;
    itemKey: string;
    selectedKeys: string[];
    mode: "append" | "replace";
    source: "manual-apply" | "batch-apply";
    valueTier?: ValueTier | null;
    addSuggestedTags?: string[];
  }): Promise<UndoRecord | null> {
    const cols = this.getCollectionsSnapshot();
    const undo = await this.repo.applyCollections({
      itemID: params.itemID,
      targetCollectionKeys: params.selectedKeys,
      collections: cols,
      mode: params.mode,
      removeNonLeafKeys: this.config.removeNonLeafOnAutoFile,
      valueTier: params.valueTier,
      valueTagPrefix: this.config.valueTagPrefix,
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
        if (params.valueTier !== undefined) {
          rec.appliedValueTier = params.valueTier;
        }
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
      valueTier?: ValueTier | null;
    }>,
    options: {
      mode: "append" | "replace";
      applyValueTags?: boolean;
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
            const valTier =
              options.applyValueTags && entry.valueTier ? entry.valueTier : undefined;
            const undo = await this.repo.applyCollections({
              itemID: entry.itemID,
              targetCollectionKeys: entry.selectedKeys,
              collections: cols,
              mode: options.mode,
              removeNonLeafKeys: this.config.removeNonLeafOnAutoFile,
              valueTier: valTier,
              valueTagPrefix: this.config.valueTagPrefix,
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
            if (options.applyValueTags && entry.valueTier) {
              rec.appliedValueTier = entry.valueTier;
            }
          }

          const updatedDoc = await this.repo.getItemDocumentById(
            entry.itemID,
            cols.idToKey,
            { includeFulltext: false, includeNotes: false },
          );
          if (updatedDoc) {
            this.engine.upsertItem(updatedDoc, { skipProfileRebuild: true });
          }
          const deltaParts: string[] = [];
          if (undo.addedCollectionKeys.length > 0) {
            deltaParts.push(`+${undo.addedCollectionKeys.length}`);
          }
          if (undo.removedCollectionKeys.length > 0) {
            deltaParts.push(`-${undo.removedCollectionKeys.length}`);
          }
          if (options.applyValueTags && entry.valueTier) {
            deltaParts.push(`标${entry.valueTier}级`);
          }
          options.onItemState?.(
            entry.itemKey,
            "applied",
            deltaParts.join(" / ") || "已更新",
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
