import type { CollectionNode, ItemDocument, UndoRecord } from "../core/types.ts";
import { extractItemDocument } from "./extractor.ts";

export interface LibraryCollectionsSnapshot {
  collections: CollectionNode[];
  byKey: Map<string, CollectionNode>;
  idToKey: Map<number, string>;
  keyToId: Map<string, number>;
}

export class ZoteroRepository {
  private selfMutatingIds = new Set<number>();

  isSelfMutating(itemID: number): boolean {
    return this.selfMutatingIds.has(itemID);
  }

  loadCollections(libraryID: number): LibraryCollectionsSnapshot {
    const rawCols: any[] = Zotero.Collections.getByLibrary(libraryID, true) ?? [];
    const byId = new Map<number, any>();
    const parentIds = new Set<number>();

    for (const c of rawCols) {
      byId.set(Number(c.id), c);
      if (c.parentID) {
        parentIds.add(Number(c.parentID));
      }
    }

    const buildPath = (cid: number): string => {
      const parts: string[] = [];
      const seen = new Set<number>();
      let curr: number | null = cid;
      while (curr !== null && byId.has(curr) && !seen.has(curr)) {
        seen.add(curr);
        const node = byId.get(curr);
        parts.push(String(node.name ?? ""));
        curr = node.parentID ? Number(node.parentID) : null;
      }
      return parts.reverse().join("/");
    };

    const collections: CollectionNode[] = [];
    const byKey = new Map<string, CollectionNode>();
    const idToKey = new Map<number, string>();
    const keyToId = new Map<string, number>();

    for (const c of rawCols) {
      const id = Number(c.id);
      const key = String(c.key);
      const path = buildPath(id);
      const parentObj = c.parentID ? byId.get(Number(c.parentID)) : null;
      let itemCount = 0;
      try {
        itemCount = c.getChildItems?.(true, false)?.length ?? 0;
      } catch {
        itemCount = 0;
      }

      const node: CollectionNode = {
        id,
        key,
        name: String(c.name ?? ""),
        parentKey: parentObj ? String(parentObj.key) : null,
        path,
        depth: path.split("/").length - 1,
        isLeaf: !parentIds.has(id),
        itemCount,
        libraryID,
      };
      collections.push(node);
      byKey.set(key, node);
      idToKey.set(id, key);
      keyToId.set(key, id);
    }

    collections.sort((a, b) => a.path.localeCompare(b.path));
    return { collections, byKey, idToKey, keyToId };
  }

  /**
   * Load all regular items in the library for BM25 indexing.
   * Uses chunked yielding so the Zotero UI remains smooth on 4,000+ item libraries.
   */
  async loadLibraryDocumentsForIndex(
    libraryID: number,
    idToKey: Map<number, string>,
    onProgress?: (done: number, total: number) => void,
  ): Promise<ItemDocument[]> {
    const allItems: any[] = await Zotero.Items.getAll(libraryID, false, false);
    const regularItems = allItems.filter(
      (it) => it && it.isRegularItem?.() && !it.deleted,
    );

    const docs: ItemDocument[] = [];
    const total = regularItems.length;

    for (let i = 0; i < total; i++) {
      const item = regularItems[i];
      const doc = await extractItemDocument(item, idToKey, {
        includeFulltext: false,
        includeNotes: false,
      });
      docs.push(doc);

      if ((i + 1) % 150 === 0) {
        onProgress?.(i + 1, total);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }

    onProgress?.(total, total);
    return docs;
  }

  async getItemDocumentById(
    itemID: number,
    idToKey: Map<number, string>,
    options: {
      includeFulltext?: boolean;
      includeNotes?: boolean;
      triggerIndexingIfMissing?: boolean;
      fulltextMaxChars?: number;
    } = {},
  ): Promise<ItemDocument | null> {
    const item = await Zotero.Items.getAsync(itemID);
    if (!item || !item.isRegularItem?.() || item.deleted) return null;
    return extractItemDocument(item, idToKey, options);
  }

  async getSampleItemsForCollection(
    collectionID: number,
    idToKey: Map<number, string>,
    limit = 12,
  ): Promise<ItemDocument[]> {
    const col = Zotero.Collections.get(collectionID);
    if (!col) return [];
    const childItems: any[] = col.getChildItems?.(false, false) ?? [];
    const regular = childItems.filter(
      (it) => it && it.isRegularItem?.() && !it.deleted,
    );
    // Take evenly distributed / most recent items up to limit
    regular.sort((a, b) =>
      String(b.dateAdded ?? "").localeCompare(String(a.dateAdded ?? "")),
    );
    const picked = regular.slice(0, limit);
    const docs: ItemDocument[] = [];
    for (const it of picked) {
      docs.push(
        await extractItemDocument(it, idToKey, {
          includeFulltext: false,
          includeNotes: false,
        }),
      );
    }
    return docs;
  }

  async findTargetItemsForBatch(params: {
    libraryID: number;
    collections: LibraryCollectionsSnapshot;
    leafOnly: boolean;
    scope: "unfiled-or-nonleaf" | "collection";
    collectionID?: number;
  }): Promise<number[]> {
    const { libraryID, collections, leafOnly, scope, collectionID } = params;

    if (scope === "collection" && collectionID !== undefined) {
      const col = Zotero.Collections.get(collectionID);
      if (!col) return [];
      const childItems: any[] = col.getChildItems(false, false) ?? [];
      return childItems
        .filter((it) => it && it.isRegularItem?.() && !it.deleted)
        .map((it) => Number(it.id));
    }

    const allItems: any[] = await Zotero.Items.getAll(libraryID, false, false);
    const results: number[] = [];

    for (const it of allItems) {
      if (!it || !it.isRegularItem?.() || it.deleted) continue;
      const colIDs: number[] = it.getCollections?.() ?? [];
      if (colIDs.length === 0) {
        results.push(Number(it.id));
        continue;
      }
      if (leafOnly) {
        const hasLeaf = colIDs.some((cid) => {
          const k = collections.idToKey.get(cid);
          return k ? collections.byKey.get(k)?.isLeaf : false;
        });
        if (!hasLeaf) {
          results.push(Number(it.id));
        }
      }
    }

    return results;
  }

  /**
   * Apply collection assignments safely through Zotero's own transaction API (saveTx).
   * Returns an exact UndoRecord capturing only the real delta applied.
   */
  async applyCollections(params: {
    itemID: number;
    targetCollectionKeys: string[];
    collections: LibraryCollectionsSnapshot;
    mode: "append" | "replace";
    removeNonLeafKeys?: boolean;
    addTag?: string;
    source: UndoRecord["source"];
    insideTransaction?: boolean;
  }): Promise<UndoRecord | null> {
    const {
      itemID,
      targetCollectionKeys,
      collections,
      mode,
      removeNonLeafKeys = false,
      addTag,
      source,
      insideTransaction = false,
    } = params;

    const item = await Zotero.Items.getAsync(itemID);
    if (!item || !item.isRegularItem?.() || item.deleted) return null;

    const currentColIDs: number[] = item.getCollections?.() ?? [];
    const currentKeys = new Set(
      currentColIDs
        .map((cid) => collections.idToKey.get(cid))
        .filter((k): k is string => Boolean(k)),
    );

    const targetSet = new Set(
      targetCollectionKeys.filter((k) => collections.keyToId.has(k)),
    );
    if (targetSet.size === 0) return null;

    const addedKeys: string[] = [];
    const removedKeys: string[] = [];
    const addedTags: string[] = [];

    this.selfMutatingIds.add(itemID);
    try {
      for (const k of targetSet) {
        if (!currentKeys.has(k)) {
          const cid = collections.keyToId.get(k)!;
          item.addToCollection(cid);
          addedKeys.push(k);
        }
      }

      if (mode === "replace") {
        for (const k of currentKeys) {
          if (!targetSet.has(k)) {
            const cid = collections.keyToId.get(k);
            if (cid !== undefined) {
              item.removeFromCollection(cid);
              removedKeys.push(k);
            }
          }
        }
      } else if (removeNonLeafKeys) {
        for (const k of currentKeys) {
          const node = collections.byKey.get(k);
          if (node && !node.isLeaf && !targetSet.has(k)) {
            item.removeFromCollection(node.id);
            removedKeys.push(k);
          }
        }
      }

      const cleanTag = addTag?.trim();
      if (cleanTag && (addedKeys.length > 0 || removedKeys.length > 0)) {
        const hasTag = item.hasTag?.(cleanTag);
        if (!hasTag) {
          item.addTag(cleanTag);
          addedTags.push(cleanTag);
        }
      }

      if (addedKeys.length === 0 && removedKeys.length === 0 && addedTags.length === 0) {
        return null;
      }

      if (insideTransaction) {
        await item.save();
      } else {
        await item.saveTx();
      }

      return {
        id: `undo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        itemID,
        itemKey: String(item.key),
        itemTitle: String(item.getField("title", false, true) ?? ""),
        addedCollectionKeys: addedKeys,
        removedCollectionKeys: removedKeys,
        addedTags,
        timestamp: new Date().toISOString(),
        source,
      };
    } finally {
      setTimeout(() => this.selfMutatingIds.delete(itemID), 1200);
    }
  }

  /**
   * Remove a single collection from an item safely via saveTx and return an UndoRecord.
   */
  async removeSingleCollection(params: {
    itemID: number;
    collectionKey: string;
    collections: LibraryCollectionsSnapshot;
  }): Promise<UndoRecord | null> {
    const { itemID, collectionKey, collections } = params;
    const cid = collections.keyToId.get(collectionKey);
    if (cid === undefined) return null;

    const item = await Zotero.Items.getAsync(itemID);
    if (!item || !item.isRegularItem?.() || item.deleted) return null;

    const currentIDs: number[] = item.getCollections?.() ?? [];
    if (!currentIDs.includes(cid)) return null;

    this.selfMutatingIds.add(itemID);
    try {
      item.removeFromCollection(cid);
      await item.saveTx();
      return {
        id: `undo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        itemID,
        itemKey: String(item.key),
        itemTitle: String(item.getField("title", false, true) ?? ""),
        addedCollectionKeys: [],
        removedCollectionKeys: [collectionKey],
        addedTags: [],
        timestamp: new Date().toISOString(),
        source: "manual-apply",
      };
    } finally {
      setTimeout(() => this.selfMutatingIds.delete(itemID), 1200);
    }
  }

  /**
   * Reverse an UndoRecord via Zotero's transaction API.
   */
  async undoRecord(
    record: UndoRecord,
    collections: LibraryCollectionsSnapshot,
  ): Promise<boolean> {
    const item = await Zotero.Items.getAsync(record.itemID);
    if (!item || !item.isRegularItem?.() || item.deleted) return false;

    this.selfMutatingIds.add(record.itemID);
    try {
      for (const k of record.addedCollectionKeys) {
        const cid = collections.keyToId.get(k);
        if (cid !== undefined) {
          item.removeFromCollection(cid);
        }
      }
      for (const k of record.removedCollectionKeys) {
        const cid = collections.keyToId.get(k);
        if (cid !== undefined) {
          item.addToCollection(cid);
        }
      }
      for (const t of record.addedTags) {
        if (item.hasTag?.(t)) {
          item.removeTag(t);
        }
      }
      await item.saveTx();
      return true;
    } finally {
      setTimeout(() => this.selfMutatingIds.delete(record.itemID), 1200);
    }
  }
}
