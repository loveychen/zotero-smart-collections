import {
  decodeSyncNoteHtml,
  encodeSyncNoteHtml,
  SYNC_NOTE_TAG,
  type SyncEnvelope,
} from "../core/sync-merge.ts";

/**
 * Stores and retrieves Smart Collections PromptProfile + non-sensitive shared prefs
 * inside a dedicated Zotero Standalone Note tagged `_smart-collections-sync`.
 * Rides Zotero's native cloud data sync for free (0 external servers, 0 storage quota).
 */
export class ZoteroCloudNoteSync {
  private selfMutatingNoteIds = new Set<number>();

  isSelfMutating(itemID: number): boolean {
    return this.selfMutatingNoteIds.has(itemID);
  }

  /**
   * Locate the existing Sync Note in the user's personal library.
   * If duplicate sync notes exist (e.g. from offline race on two machines), picks the newest one.
   */
  async findSyncNote(libraryID: number): Promise<any | null> {
    try {
      const s = new Zotero.Search({ libraryID });
      s.addCondition("itemType", "is", "note");
      s.addCondition("tag", "is", SYNC_NOTE_TAG);
      const ids: number[] = await s.search();
      if (!ids || ids.length === 0) return null;

      const notes: any[] = await Zotero.Items.getAsync(ids);
      const valid = notes.filter(
        (n) => n && n.isNote?.() && !n.deleted && !n.parentItemID,
      );
      if (valid.length === 0) return null;

      valid.sort((a, b) =>
        String(b.dateModified ?? "").localeCompare(String(a.dateModified ?? "")),
      );
      return valid[0];
    } catch (err) {
      Zotero.debug(`[SmartCollections] findSyncNote failed: ${String(err)}`);
      return null;
    }
  }

  async readRemoteEnvelope(libraryID: number): Promise<{
    noteKey: string;
    noteID: number;
    envelope: SyncEnvelope;
  } | null> {
    const note = await this.findSyncNote(libraryID);
    if (!note) return null;
    const html = String(note.getNote?.() ?? "");
    const envelope = decodeSyncNoteHtml(html);
    if (!envelope) return null;
    return {
      noteKey: String(note.key),
      noteID: Number(note.id),
      envelope,
    };
  }

  async writeRemoteEnvelope(
    libraryID: number,
    envelope: SyncEnvelope,
  ): Promise<{ noteKey: string; noteID: number; bytes: number }> {
    const html = encodeSyncNoteHtml(envelope);
    if (html.length > 240000) {
      throw new Error(
        `同步数据体积 (${Math.round(html.length / 1024)} KB) 接近 Zotero 单条 Note 上限 (250 KB)，请精简部分目录描述后重试。`,
      );
    }

    let note = await this.findSyncNote(libraryID);
    if (!note) {
      note = new Zotero.Item("note");
      note.libraryID = libraryID;
      note.addTag(SYNC_NOTE_TAG);
    }

    note.setNote(html);
    if (!note.hasTag?.(SYNC_NOTE_TAG)) {
      note.addTag(SYNC_NOTE_TAG);
    }

    if (note.id) this.selfMutatingNoteIds.add(Number(note.id));
    try {
      await note.saveTx();
      const noteID = Number(note.id);
      this.selfMutatingNoteIds.add(noteID);
      setTimeout(() => this.selfMutatingNoteIds.delete(noteID), 2000);
      return {
        noteKey: String(note.key),
        noteID,
        bytes: html.length,
      };
    } catch (err) {
      if (note.id) this.selfMutatingNoteIds.delete(Number(note.id));
      throw err;
    }
  }
}
