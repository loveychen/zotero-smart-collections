import { SYNC_NOTE_TAG } from "../core/sync-merge.ts";

export interface WatcherCallbacks {
  getDebounceMs: () => number;
  isAutoEnabled: () => boolean;
  isLibraryEnabled: (libraryID: number) => boolean;
  isSelfMutating: (itemID: number) => boolean;
  isSyncNoteSelfMutating: (itemID: number) => boolean;
  onSyncNoteRemoteChanged: () => Promise<void>;
  onItemReadyForAutoRecommend: (itemID: number) => Promise<void>;
  onItemIndexDirty: (itemID: number, deleted: boolean) => Promise<void>;
  onCollectionsChanged: (addedCollectionNames: string[]) => Promise<void>;
}

/**
 * Listens to Zotero Notifier events with debouncing, manual-touch protection,
 * and bounded async concurrency so bulk imports never overwhelm Zotero or LLM APIs.
 */
export class ZoteroLibraryWatcher {
  private notifierID: string | null = null;
  private debounceTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private manuallyTouchedItemIDs = new Set<number>();
  private collectionsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private syncPullTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingAddedCollectionNames: string[] = [];
  private queue: number[] = [];
  private activeCount = 0;
  private maxConcurrency = 2;
  private stopped = false;

  constructor(private callbacks: WatcherCallbacks) {}

  setConcurrency(n: number): void {
    this.maxConcurrency = Math.max(1, Math.min(5, Math.round(n)));
  }

  markManuallyTouched(itemID: number): void {
    this.manuallyTouchedItemIDs.add(itemID);
  }

  isManuallyTouched(itemID: number): boolean {
    return this.manuallyTouchedItemIDs.has(itemID);
  }

  start(): void {
    this.stopped = false;
    if (this.notifierID) return;

    const observer = {
      notify: (
        event: string,
        type: string,
        ids: Array<number | string>,
        _extraData: any,
      ) => {
        if (this.stopped) return;
        this.handleNotify(event, type, ids);
      },
    };

    this.notifierID = Zotero.Notifier.registerObserver(
      observer,
      ["item", "collection", "collection-item"],
      "smart-collections",
      90,
    );
  }

  stop(): void {
    this.stopped = true;
    if (this.notifierID) {
      try {
        Zotero.Notifier.unregisterObserver(this.notifierID);
      } catch {
        // ignore
      }
      this.notifierID = null;
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    if (this.collectionsRefreshTimer) {
      clearTimeout(this.collectionsRefreshTimer);
      this.collectionsRefreshTimer = null;
    }
    if (this.syncPullTimer) {
      clearTimeout(this.syncPullTimer);
      this.syncPullTimer = null;
    }
    this.queue.length = 0;
  }

  private handleNotify(
    event: string,
    type: string,
    ids: Array<number | string>,
  ): void {
    if (type === "collection") {
      if (event === "add") {
        for (const rawId of ids) {
          const cid = Number(rawId);
          try {
            const col = Zotero.Collections.get(cid);
            if (col?.name) this.pendingAddedCollectionNames.push(String(col.name));
          } catch {
            // ignore
          }
        }
        this.scheduleCollectionsRefresh();
      } else if (event === "modify" || event === "delete") {
        this.scheduleCollectionsRefresh();
      }
      return;
    }

    if (type === "collection-item") {
      // id format in Zotero collection-item notifier is "<collectionID>-<itemID>"
      for (const rawId of ids) {
        const parts = String(rawId).split("-");
        const itemID = Number(parts[1]);
        if (!Number.isInteger(itemID) || itemID <= 0) continue;

        if (!this.callbacks.isSelfMutating(itemID)) {
          this.manuallyTouchedItemIDs.add(itemID);
        }
        // Keep BM25 index fresh with updated collection membership
        void this.callbacks.onItemIndexDirty(itemID, false).catch(() => {});
      }
      return;
    }

    if (type === "item") {
      const numericIds = ids.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
      if (numericIds.length === 0) return;

      if (event === "delete" || event === "trash") {
        for (const id of numericIds) {
          this.cancelDebounce(id);
          void this.callbacks.onItemIndexDirty(id, true).catch(() => {});
        }
        return;
      }

      if (event === "add" || event === "modify") {
        void this.processItemEvents(event, numericIds);
      }
    }
  }

  private async processItemEvents(event: string, itemIDs: number[]): Promise<void> {
    try {
      const items: any[] = await Zotero.Items.getAsync(itemIDs);
      for (const item of items) {
        if (!item || item.deleted) continue;
        const libID = Number(item.libraryID);
        if (!this.callbacks.isLibraryEnabled(libID)) continue;

        // Detect remote updates to the Smart Collections Sync Note (from Zotero Cloud Sync)
        if (item.isNote?.() && !item.parentItemID && item.hasTag?.(SYNC_NOTE_TAG)) {
          const noteID = Number(item.id);
          if (!this.callbacks.isSyncNoteSelfMutating(noteID)) {
            this.scheduleSyncPull();
          }
          continue;
        }

        // If an attachment just arrived (e.g., PDF downloaded by Connector),
        // re-schedule its parent regular item if parent hasn't been manually filed.
        if (item.isAttachment?.()) {
          const parentID = Number(item.parentItemID);
          if (
            event === "add" &&
            parentID > 0 &&
            this.callbacks.isAutoEnabled() &&
            !this.manuallyTouchedItemIDs.has(parentID)
          ) {
            this.scheduleAutoRecommend(parentID);
          }
          continue;
        }

        if (!item.isRegularItem?.()) continue;
        const itemID = Number(item.id);
        if (this.callbacks.isSelfMutating(itemID)) continue;

        if (event === "modify") {
          void this.callbacks.onItemIndexDirty(itemID, false).catch(() => {});
        }

        if (event === "add" && this.callbacks.isAutoEnabled()) {
          this.scheduleAutoRecommend(itemID);
        }
      }
    } catch (err) {
      Zotero.debug(`[SmartCollections] Watcher event error: ${String(err)}`);
    }
  }

  private scheduleAutoRecommend(itemID: number): void {
    this.cancelDebounce(itemID);
    const delayMs = this.callbacks.getDebounceMs();
    const timer = setTimeout(() => {
      this.debounceTimers.delete(itemID);
      if (this.stopped) return;
      if (!this.queue.includes(itemID)) {
        this.queue.push(itemID);
        void this.drainQueue();
      }
    }, delayMs);
    this.debounceTimers.set(itemID, timer);
  }

  private cancelDebounce(itemID: number): void {
    const existing = this.debounceTimers.get(itemID);
    if (existing) {
      clearTimeout(existing);
      this.debounceTimers.delete(itemID);
    }
  }

  private scheduleSyncPull(): void {
    if (this.syncPullTimer) clearTimeout(this.syncPullTimer);
    this.syncPullTimer = setTimeout(() => {
      this.syncPullTimer = null;
      if (!this.stopped) {
        void this.callbacks.onSyncNoteRemoteChanged().catch(() => {});
      }
    }, 1200);
  }

  private scheduleCollectionsRefresh(): void {
    if (this.collectionsRefreshTimer) {
      clearTimeout(this.collectionsRefreshTimer);
    }
    this.collectionsRefreshTimer = setTimeout(() => {
      this.collectionsRefreshTimer = null;
      const added = [...this.pendingAddedCollectionNames];
      this.pendingAddedCollectionNames.length = 0;
      if (!this.stopped) {
        void this.callbacks.onCollectionsChanged(added).catch(() => {});
      }
    }, 1000);
  }

  private async drainQueue(): Promise<void> {
    while (!this.stopped && this.activeCount < this.maxConcurrency && this.queue.length > 0) {
      const nextId = this.queue.shift()!;
      this.activeCount++;
      void (async () => {
        try {
          if (!this.manuallyTouchedItemIDs.has(nextId)) {
            await this.callbacks.onItemReadyForAutoRecommend(nextId);
          }
        } catch (err) {
          Zotero.debug(`[SmartCollections] Auto-recommend failed for ${nextId}: ${String(err)}`);
        } finally {
          this.activeCount--;
          void this.drainQueue();
        }
      })();
    }
  }
}
