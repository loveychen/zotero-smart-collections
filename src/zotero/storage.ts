import type { SerializedBM25Index } from "../core/bm25-engine.ts";
import type { PromptProfile, RecommendationResult, UndoRecord } from "../core/types.ts";
import type { ValueSnapshotV2 } from "../core/value-v2.ts";

const DIR_NAME = "smart-collections";
const VALUE_V2_DIR = "value-v2";
const INDEX_FILE = "bm25-index.v1.json";
const RECS_FILE = "recommendations-cache.v1.json";
const UNDO_FILE = "undo-log.v1.json";
const PROMPT_PROFILE_FILE = "prompt-profile.v1.json";

const MAX_CACHED_RECS = 2000;
const MAX_UNDO_RECORDS = 200;

export class PluginStorage {
  private getBaseDir(): string {
    return PathUtils.join(Zotero.DataDirectory.dir, DIR_NAME);
  }

  private async ensureDir(): Promise<string> {
    const dir = this.getBaseDir();
    await IOUtils.makeDirectory(dir, { ignoreExisting: true });
    return dir;
  }

  private async writeJsonAtomic(filename: string, payload: unknown): Promise<void> {
    const dir = await this.ensureDir();
    const targetPath = PathUtils.join(dir, filename);
    const tmpPath = PathUtils.join(dir, `${filename}.${Date.now()}.tmp`);
    const json = JSON.stringify(payload);
    await IOUtils.writeUTF8(tmpPath, json);
    await IOUtils.move(tmpPath, targetPath);
  }

  private async readJsonSafe<T>(filename: string): Promise<T | null> {
    try {
      const path = PathUtils.join(this.getBaseDir(), filename);
      if (!(await IOUtils.exists(path))) return null;
      const text = await IOUtils.readUTF8(path);
      return JSON.parse(text) as T;
    } catch (err) {
      Zotero.debug(`[SmartCollections] Failed reading ${filename}: ${String(err)}`);
      return null;
    }
  }

  async loadBM25Index(): Promise<SerializedBM25Index | null> {
    return this.readJsonSafe<SerializedBM25Index>(INDEX_FILE);
  }

  async saveBM25Index(snapshot: SerializedBM25Index): Promise<void> {
    await this.writeJsonAtomic(INDEX_FILE, snapshot);
  }

  async loadRecommendations(): Promise<Record<string, RecommendationResult>> {
    const data = await this.readJsonSafe<Record<string, RecommendationResult>>(RECS_FILE);
    return data && typeof data === "object" ? data : {};
  }

  async saveRecommendations(map: Record<string, RecommendationResult>): Promise<void> {
    const entries = Object.entries(map);
    let trimmed = map;
    if (entries.length > MAX_CACHED_RECS) {
      entries.sort((a, b) => (b[1].createdAt || "").localeCompare(a[1].createdAt || ""));
      trimmed = Object.fromEntries(entries.slice(0, MAX_CACHED_RECS));
    }
    await this.writeJsonAtomic(RECS_FILE, trimmed);
  }

  async loadUndoLog(): Promise<UndoRecord[]> {
    const data = await this.readJsonSafe<UndoRecord[]>(UNDO_FILE);
    return Array.isArray(data) ? data : [];
  }

  async saveUndoLog(records: UndoRecord[]): Promise<void> {
    const trimmed = records.slice(0, MAX_UNDO_RECORDS);
    await this.writeJsonAtomic(UNDO_FILE, trimmed);
  }

  async loadPromptProfile(): Promise<PromptProfile | null> {
    const data = await this.readJsonSafe<PromptProfile>(PROMPT_PROFILE_FILE);
    return data && data.version === 1 ? data : null;
  }

  async savePromptProfile(profile: PromptProfile): Promise<void> {
    await this.writeJsonAtomic(PROMPT_PROFILE_FILE, {
      ...profile,
      version: 1,
      updatedAt: new Date().toISOString(),
    });
  }

  private getValueV2LibraryDir(libraryID: number): string {
    return PathUtils.join(this.getBaseDir(), VALUE_V2_DIR, String(libraryID));
  }

  async saveValueSnapshotV2(snapshot: ValueSnapshotV2): Promise<void> {
    const dir = this.getValueV2LibraryDir(snapshot.ref.libraryID);
    await IOUtils.makeDirectory(dir, { ignoreExisting: true });
    const safeKey = snapshot.ref.itemKey.replace(/[^A-Za-z0-9_-]/g, "_");
    const targetPath = PathUtils.join(dir, `${safeKey}.json`);
    const tmpPath = PathUtils.join(dir, `${safeKey}.${Date.now()}.tmp`);
    await IOUtils.writeUTF8(tmpPath, JSON.stringify(snapshot));
    await IOUtils.move(tmpPath, targetPath);
  }

  async loadValueSnapshotV2(
    libraryID: number,
    itemKey: string,
  ): Promise<ValueSnapshotV2 | null> {
    try {
      const safeKey = itemKey.replace(/[^A-Za-z0-9_-]/g, "_");
      const path = PathUtils.join(this.getValueV2LibraryDir(libraryID), `${safeKey}.json`);
      if (!(await IOUtils.exists(path))) return null;
      const raw = await IOUtils.readUTF8(path);
      const parsed = JSON.parse(raw) as ValueSnapshotV2;
      return parsed && parsed.v === 2 && parsed.ref?.itemKey ? parsed : null;
    } catch {
      return null;
    }
  }

  async loadAllValueSnapshotsV2(libraryID: number): Promise<Map<string, ValueSnapshotV2>> {
    const out = new Map<string, ValueSnapshotV2>();
    try {
      const dir = this.getValueV2LibraryDir(libraryID);
      if (!(await IOUtils.exists(dir))) return out;
      const children: string[] = await IOUtils.getChildren(dir);
      for (const childPath of children) {
        if (!childPath.endsWith(".json")) continue;
        try {
          const raw = await IOUtils.readUTF8(childPath);
          const parsed = JSON.parse(raw) as ValueSnapshotV2;
          if (parsed && parsed.v === 2 && parsed.ref?.itemKey) {
            out.set(parsed.ref.itemKey, parsed);
          }
        } catch {
          // ignore single corrupt file
        }
      }
    } catch (err) {
      Zotero.debug(`[SmartCollections] Failed loading value-v2 snapshots: ${String(err)}`);
    }
    return out;
  }

  async writeExternalTextFile(filePath: string, content: string): Promise<void> {
    await IOUtils.writeUTF8(filePath, content);
  }

  async readExternalTextFile(filePath: string): Promise<string | null> {
    if (!filePath || !filePath.trim()) return null;
    try {
      const cleaned = filePath.trim();
      if (!(await IOUtils.exists(cleaned))) return null;
      return await IOUtils.readUTF8(cleaned);
    } catch (err) {
      Zotero.debug(`[SmartCollections] Cannot read external file ${filePath}: ${String(err)}`);
      return null;
    }
  }
}
