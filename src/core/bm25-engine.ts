import {
  extractArxivId,
  titleTokenSimilarity,
  tokenizeWeighted,
} from "./tokenizer.ts";
import { getTaxonomyDescription } from "./taxonomy-parser.ts";
import {
  STATUS_TAG_FILTER,
  type BM25QueryResult,
  type CandidateScore,
  type CollectionNode,
  type DuplicateHint,
  type ExemplarMatch,
  type ItemDocument,
  type TaxonomyRuleSet,
} from "./types.ts";

export interface BM25BuildOptions {
  leafOnly?: boolean;
  chunkSize?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface BM25QueryOptions {
  topK?: number;
  leafOnly?: boolean;
  excludeItemKey?: string;
}

interface IndexedItemMeta {
  key: string;
  title: string;
  year: string;
  doi?: string;
  arxivId?: string | null;
  collectionKeys: string[];
  dateModified: string;
  docLength: number;
  terms: Array<[string, number]>;
}

interface CollectionProfileDoc {
  collectionKey: string;
  docLength: number;
  terms: Map<string, number>;
}

export interface SerializedBM25Index {
  version: 1;
  builtAt: string;
  leafOnly: boolean;
  collections: CollectionNode[];
  items: IndexedItemMeta[];
}

function mergeWeighted(
  target: Map<string, number>,
  source: Map<string, number>,
  multiplier: number,
  perTermCap = 12,
): void {
  for (const [term, w] of source) {
    const prev = target.get(term) ?? 0;
    target.set(term, Math.min(perTermCap, prev + w * multiplier));
  }
}

function extractYear(dateStr: string): string {
  const m = dateStr.match(/\b(19|20)\d{2}\b/);
  return m ? m[0]! : "";
}

function cleanTags(tags: string[]): string[] {
  return tags.filter((t) => {
    const norm = t.trim().toLowerCase();
    if (!norm || STATUS_TAG_FILTER.has(norm)) return false;
    // Exclude plugin-managed learning value triage tags (e.g. val/S-必精读) from BM25 topic signals
    if (/^(?:#?val\/|value\/)[sabc](?:$|[-_\s:])/i.test(norm)) return false;
    return true;
  });
}

function buildItemTermVector(item: ItemDocument): Map<string, number> {
  const vec = new Map<string, number>();

  if (item.title) {
    mergeWeighted(vec, tokenizeWeighted(item.title, { includeEnBigrams: true, maxTokens: 200 }), 3.0, 15);
  }
  const meaningfulTags = cleanTags(item.tags);
  if (meaningfulTags.length > 0) {
    mergeWeighted(vec, tokenizeWeighted(meaningfulTags.join(" "), { includeEnBigrams: true, maxTokens: 120 }), 2.0, 10);
  }
  if (item.abstractNote) {
    mergeWeighted(vec, tokenizeWeighted(item.abstractNote, { includeEnBigrams: false, maxTokens: 1000 }), 1.5, 12);
  }
  if (item.publicationTitle) {
    mergeWeighted(vec, tokenizeWeighted(item.publicationTitle, { maxTokens: 60 }), 0.8, 6);
  }
  const body = [item.notesExcerpt, item.fulltextExcerpt].filter(Boolean).join("\n");
  if (body) {
    mergeWeighted(vec, tokenizeWeighted(body, { includeEnBigrams: false, maxTokens: 2200 }), 0.6, 8);
  }

  return vec;
}

function buildQueryTermVector(item: ItemDocument): {
  terms: Array<[string, number]>;
  rawCharLength: number;
} {
  const vec = buildItemTermVector(item);
  // Sublinear query term damping + cap to top-200 terms for speed and noise resistance
  const entries: Array<[string, number]> = [];
  for (const [term, w] of vec) {
    entries.push([term, 1 + Math.log1p(w)]);
  }
  entries.sort((a, b) => b[1] - a[1]);

  const rawText = [item.title, item.abstractNote, item.notesExcerpt, item.fulltextExcerpt]
    .filter(Boolean)
    .join(" ")
    .trim();

  return {
    terms: entries.slice(0, 200),
    rawCharLength: rawText.length,
  };
}

function computeIdf(docCount: number, df: number): number {
  if (docCount <= 0 || df <= 0) return 0;
  return Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
}

export class DualChannelBM25Engine {
  private collectionsByKey = new Map<string, CollectionNode>();
  private targetCollectionKeys: string[] = [];
  private leafOnly = true;
  private rules: TaxonomyRuleSet | null = null;

  // Channel B: Item-level inverted index
  private items: IndexedItemMeta[] = [];
  private itemKeyToIdx = new Map<string, number>();
  private itemPostings = new Map<string, Array<[number, number]>>();
  private avgItemDocLen = 1;

  // Channel A: Collection macro-profile inverted index
  private collectionProfiles = new Map<string, CollectionProfileDoc>();
  private profilePostings = new Map<string, Array<[string, number]>>();
  private avgProfileDocLen = 1;

  private builtAt = "";

  get stats(): {
    indexedItems: number;
    totalCollections: number;
    targetCollections: number;
    builtAt: string;
    leafOnly: boolean;
  } {
    return {
      indexedItems: this.items.length,
      totalCollections: this.collectionsByKey.size,
      targetCollections: this.targetCollectionKeys.length,
      builtAt: this.builtAt,
      leafOnly: this.leafOnly,
    };
  }

  getCollections(): CollectionNode[] {
    return Array.from(this.collectionsByKey.values());
  }

  getTargetCollections(): CollectionNode[] {
    return this.targetCollectionKeys
      .map((k) => this.collectionsByKey.get(k))
      .filter((c): c is CollectionNode => Boolean(c));
  }

  /**
   * Extract top discriminative TF-IDF terms for a given collection from the local item index.
   * Powers both offline BM25 cold-start and LLM cold-start profiling in Stage 1.
   */
  getCollectionCharacteristicTerms(collectionKey: string, limit = 15): string[] {
    const members = this.items.filter(
      (it) => it.key && it.docLength > 0 && it.collectionKeys.includes(collectionKey),
    );
    if (members.length === 0) return [];

    const totalItems = Math.max(1, this.itemKeyToIdx.size);
    const termAccum = new Map<string, number>();
    const termDf = new Map<string, number>();

    for (const m of members) {
      for (const [term, w] of m.terms) {
        // Prefer readable terms (skip 1-char CJK noise or internal bigram glue if ugly)
        if (term.length < 2) continue;
        termAccum.set(term, (termAccum.get(term) ?? 0) + Math.min(w, 5));
        termDf.set(term, (termDf.get(term) ?? 0) + 1);
      }
    }

    const scored: Array<[string, number]> = [];
    for (const [term, sumW] of termAccum) {
      const globalDf = this.itemPostings.get(term)?.length ?? 1;
      const idf = computeIdf(totalItems, globalDf);
      const coverage = (termDf.get(term) ?? 1) / members.length;
      const sc = (sumW / members.length) * (0.4 + 0.6 * Math.sqrt(coverage)) * idf;
      if (sc > 0) scored.push([term, sc]);
    }

    scored.sort((a, b) => b[1] - a[1]);
    return scored
      .slice(0, limit)
      .map(([t]) => t.replace(/_/g, " "));
  }

  /**
   * Pick the most central (representative) historical items in a collection to serve as Anchor Items.
   */
  getCollectionRepresentativeAnchors(
    collectionKey: string,
    limit = 3,
  ): Array<{ itemKey: string; title: string; year: string }> {
    const profile = this.collectionProfiles.get(collectionKey);
    const members = this.items.filter(
      (it) => it.key && it.title && it.collectionKeys.includes(collectionKey),
    );
    if (members.length === 0) return [];
    if (!profile) {
      return members.slice(0, limit).map((m) => ({
        itemKey: m.key,
        title: m.title,
        year: m.year,
      }));
    }

    const scored = members.map((m) => {
      let overlap = 0;
      for (const [term, w] of m.terms) {
        const pw = profile.terms.get(term);
        if (pw) overlap += Math.min(w, 4) * pw;
      }
      return { m, score: overlap / Math.sqrt(Math.max(1, m.docLength)) };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((x) => ({
      itemKey: x.m.key,
      title: x.m.title,
      year: x.m.year,
    }));
  }

  setTaxonomyRules(rules: TaxonomyRuleSet | null): void {
    this.rules = rules;
    if (this.collectionsByKey.size > 0) {
      this.rebuildCollectionProfiles();
    }
  }

  /**
   * Build both Channel B (item-level BM25F) and Channel A (collection-profile BM25F)
   * asynchronously in chunks so Zotero UI never freezes.
   */
  async buildAsync(
    items: ItemDocument[],
    collections: CollectionNode[],
    rules: TaxonomyRuleSet | null = null,
    options: BM25BuildOptions = {},
  ): Promise<void> {
    const { leafOnly = true, chunkSize = 100, onProgress } = options;
    this.leafOnly = leafOnly;
    this.rules = rules;

    this.collectionsByKey.clear();
    for (const c of collections) {
      this.collectionsByKey.set(c.key, { ...c });
    }
    this.refreshTargetKeys();

    const validTargetSet = new Set(this.targetCollectionKeys);
    this.items = [];
    this.itemKeyToIdx.clear();
    this.itemPostings.clear();

    // Only index items that belong to at least one valid target collection
    const filedItems = items.filter((item) =>
      item.collectionKeys.some((k) => validTargetSet.has(k)),
    );

    let totalLen = 0;
    const total = filedItems.length;

    for (let i = 0; i < total; i++) {
      const item = filedItems[i]!;
      const validCols = item.collectionKeys.filter((k) => validTargetSet.has(k));
      const vec = buildItemTermVector(item);

      // Keep top-140 weighted terms per item (rounded to 2 decimals) to keep serialized index compact (~5MB for 4k items)
      const sortedTerms: Array<[string, number]> = Array.from(vec.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 140)
        .map(([t, w]) => [t, Math.round(w * 100) / 100]);

      let docLength = 0;
      for (const [, w] of sortedTerms) {
        docLength += w;
      }
      if (docLength <= 0) continue;

      const idx = this.items.length;
      const meta: IndexedItemMeta = {
        key: item.key,
        title: item.title,
        year: extractYear(item.date),
        doi: item.doi?.trim().toLowerCase() || undefined,
        arxivId: extractArxivId(item.url) ?? extractArxivId(item.doi) ?? extractArxivId(item.title),
        collectionKeys: validCols,
        dateModified: item.dateModified,
        docLength,
        terms: sortedTerms,
      };

      this.items.push(meta);
      this.itemKeyToIdx.set(item.key, idx);
      totalLen += docLength;

      for (const [term, w] of sortedTerms) {
        let list = this.itemPostings.get(term);
        if (!list) {
          list = [];
          this.itemPostings.set(term, list);
        }
        list.push([idx, w]);
      }

      if (chunkSize > 0 && (i + 1) % chunkSize === 0) {
        onProgress?.(i + 1, total);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }

    this.avgItemDocLen = this.items.length > 0 ? totalLen / this.items.length : 1;
    this.rebuildCollectionProfiles();
    this.builtAt = new Date().toISOString();
    onProgress?.(total, total);
  }

  /**
   * Synchronously build (handy for unit tests and CLI evaluation).
   */
  buildSync(
    items: ItemDocument[],
    collections: CollectionNode[],
    rules: TaxonomyRuleSet | null = null,
    options: Omit<BM25BuildOptions, "chunkSize" | "onProgress"> = {},
  ): void {
    const { leafOnly = true } = options;
    this.leafOnly = leafOnly;
    this.rules = rules;

    this.collectionsByKey.clear();
    for (const c of collections) {
      this.collectionsByKey.set(c.key, { ...c });
    }
    this.refreshTargetKeys();

    const validTargetSet = new Set(this.targetCollectionKeys);
    this.items = [];
    this.itemKeyToIdx.clear();
    this.itemPostings.clear();

    let totalLen = 0;
    for (const item of items) {
      const validCols = item.collectionKeys.filter((k) => validTargetSet.has(k));
      if (validCols.length === 0) continue;

      const vec = buildItemTermVector(item);
      const sortedTerms: Array<[string, number]> = Array.from(vec.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 140)
        .map(([t, w]) => [t, Math.round(w * 100) / 100]);

      let docLength = 0;
      for (const [, w] of sortedTerms) docLength += w;
      if (docLength <= 0) continue;

      const idx = this.items.length;
      this.items.push({
        key: item.key,
        title: item.title,
        year: extractYear(item.date),
        doi: item.doi?.trim().toLowerCase() || undefined,
        arxivId: extractArxivId(item.url) ?? extractArxivId(item.doi) ?? extractArxivId(item.title),
        collectionKeys: validCols,
        dateModified: item.dateModified,
        docLength,
        terms: sortedTerms,
      });
      this.itemKeyToIdx.set(item.key, idx);
      totalLen += docLength;

      for (const [term, w] of sortedTerms) {
        let list = this.itemPostings.get(term);
        if (!list) {
          list = [];
          this.itemPostings.set(term, list);
        }
        list.push([idx, w]);
      }
    }

    this.avgItemDocLen = this.items.length > 0 ? totalLen / this.items.length : 1;
    this.rebuildCollectionProfiles();
    this.builtAt = new Date().toISOString();
  }

  /**
   * Incrementally update or insert a single item in the index.
   * Pass `{ skipProfileRebuild: true }` during batch writes and call `rebuildCollectionProfiles()` once after.
   */
  upsertItem(item: ItemDocument, options: { skipProfileRebuild?: boolean } = {}): void {
    const validTargetSet = new Set(this.targetCollectionKeys);
    const validCols = item.collectionKeys.filter((k) => validTargetSet.has(k));

    const existingIdx = this.itemKeyToIdx.get(item.key);
    if (existingIdx !== undefined) {
      // Remove old postings for this item
      const oldMeta = this.items[existingIdx];
      if (oldMeta) {
        for (const [term] of oldMeta.terms) {
          const list = this.itemPostings.get(term);
          if (list) {
            const filtered = list.filter(([idx]) => idx !== existingIdx);
            if (filtered.length > 0) this.itemPostings.set(term, filtered);
            else this.itemPostings.delete(term);
          }
        }
      }
    }

    if (validCols.length === 0) {
      if (existingIdx !== undefined) {
        this.items[existingIdx] = {
          key: item.key,
          title: "",
          year: "",
          collectionKeys: [],
          dateModified: item.dateModified,
          docLength: 0,
          terms: [],
        };
        this.itemKeyToIdx.delete(item.key);
        this.recalculateAvgItemDocLen();
        if (!options.skipProfileRebuild) this.rebuildCollectionProfiles();
      }
      return;
    }

    const vec = buildItemTermVector(item);
    const sortedTerms: Array<[string, number]> = Array.from(vec.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 140)
      .map(([t, w]) => [t, Math.round(w * 100) / 100]);
    let docLength = 0;
    for (const [, w] of sortedTerms) docLength += w;
    if (docLength <= 0) return;

    const meta: IndexedItemMeta = {
      key: item.key,
      title: item.title,
      year: extractYear(item.date),
      doi: item.doi?.trim().toLowerCase() || undefined,
      arxivId: extractArxivId(item.url) ?? extractArxivId(item.doi) ?? extractArxivId(item.title),
      collectionKeys: validCols,
      dateModified: item.dateModified,
      docLength,
      terms: sortedTerms,
    };

    const targetIdx = existingIdx !== undefined ? existingIdx : this.items.length;
    if (existingIdx !== undefined) {
      this.items[existingIdx] = meta;
    } else {
      this.items.push(meta);
    }
    this.itemKeyToIdx.set(item.key, targetIdx);

    for (const [term, w] of sortedTerms) {
      let list = this.itemPostings.get(term);
      if (!list) {
        list = [];
        this.itemPostings.set(term, list);
      }
      list.push([targetIdx, w]);
    }

    this.recalculateAvgItemDocLen();
    if (!options.skipProfileRebuild) this.rebuildCollectionProfiles();
    this.builtAt = new Date().toISOString();
  }

  removeItem(itemKey: string): void {
    const existingIdx = this.itemKeyToIdx.get(itemKey);
    if (existingIdx === undefined) return;

    const oldMeta = this.items[existingIdx];
    if (oldMeta) {
      for (const [term] of oldMeta.terms) {
        const list = this.itemPostings.get(term);
        if (list) {
          const filtered = list.filter(([idx]) => idx !== existingIdx);
          if (filtered.length > 0) this.itemPostings.set(term, filtered);
          else this.itemPostings.delete(term);
        }
      }
    }
    this.items[existingIdx] = {
      key: "",
      title: "",
      year: "",
      collectionKeys: [],
      dateModified: "",
      docLength: 0,
      terms: [],
    };
    this.itemKeyToIdx.delete(itemKey);
    this.recalculateAvgItemDocLen();
    this.rebuildCollectionProfiles();
  }

  updateCollections(collections: CollectionNode[], leafOnly = this.leafOnly): void {
    this.leafOnly = leafOnly;
    this.collectionsByKey.clear();
    for (const c of collections) {
      this.collectionsByKey.set(c.key, { ...c });
    }
    this.refreshTargetKeys();
    this.rebuildCollectionProfiles();
  }

  /**
   * Dual-channel retrieval:
   * - Channel A: Collection Macro-Profile BM25F
   * - Channel B: Item-Level BM25F + Prior-Damped Top-3 kNN
   * - Fused via Reciprocal Rank Fusion (RRF)
   */
  query(item: ItemDocument, options: BM25QueryOptions = {}): BM25QueryResult {
    const start = Date.now();
    const { topK = 12, excludeItemKey = item.key } = options;

    const { terms: queryTerms, rawCharLength } = buildQueryTermVector(item);
    const insufficientContent = rawCharLength < 30 || queryTerms.length < 3;

    if (this.targetCollectionKeys.length === 0 || queryTerms.length === 0) {
      return {
        candidates: [],
        possibleDuplicate: null,
        queryTokenCount: queryTerms.length,
        insufficientContent: true,
        elapsedMs: Date.now() - start,
      };
    }

    // --- Channel A: Collection Macro-Profile BM25F ---
    const channelAScores = this.scoreCollectionProfiles(queryTerms);

    // --- Channel B: Item-Level BM25F + Debiased Top-3 kNN ---
    const { scores: channelBScores, exemplarsByCol, possibleDuplicate } =
      this.scoreItemKnn(item, queryTerms, excludeItemKey);

    // Compute rankings for both channels
    const targetCount = this.targetCollectionKeys.length;
    const rankA = new Map<string, number>();
    const rankB = new Map<string, number>();

    const sortedA = [...this.targetCollectionKeys].sort(
      (a, b) => (channelAScores.get(b) ?? 0) - (channelAScores.get(a) ?? 0),
    );
    sortedA.forEach((k, idx) => {
      rankA.set(k, (channelAScores.get(k) ?? 0) > 0 ? idx + 1 : targetCount + 15);
    });

    const sortedB = [...this.targetCollectionKeys].sort(
      (a, b) => (channelBScores.get(b) ?? 0) - (channelBScores.get(a) ?? 0),
    );
    sortedB.forEach((k, idx) => {
      rankB.set(k, (channelBScores.get(k) ?? 0) > 0 ? idx + 1 : targetCount + 15);
    });

    // Adaptive weights: cold-start libraries (<20 filed items) rely mostly on Channel A;
    // mature libraries favor debiased item kNN slightly while preserving Channel A semantic anchors.
    const activeItemsCount = this.itemKeyToIdx.size;
    const wA = activeItemsCount < 20 ? 0.9 : 0.42;
    const wB = activeItemsCount < 20 ? 0.1 : 0.58;
    const rrfK = 15;

    const candidates: CandidateScore[] = this.targetCollectionKeys.map((key) => {
      const col = this.collectionsByKey.get(key)!;
      const sA = channelAScores.get(key) ?? 0;
      const rA = rankA.get(key) ?? targetCount + 15;
      const sB = channelBScores.get(key) ?? 0;
      const rB = rankB.get(key) ?? targetCount + 15;

      const rrfScore =
        (sA > 0 ? wA / (rrfK + rA) : 0) + (sB > 0 ? wB / (rrfK + rB) : 0);

      return {
        collectionKey: key,
        collectionName: col.name,
        path: col.path,
        isLeaf: col.isLeaf,
        itemCount: col.itemCount,
        channelAScore: Number(sA.toFixed(4)),
        channelARank: rA,
        channelBScore: Number(sB.toFixed(4)),
        channelBRank: rB,
        rrfScore: Number(rrfScore.toFixed(6)),
        finalRank: 0,
        exemplars: exemplarsByCol.get(key) ?? [],
        taxonomyDescription: getTaxonomyDescription(this.rules, key, col.name),
      };
    });

    candidates.sort((a, b) => {
      if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
      if (b.channelAScore !== a.channelAScore) return b.channelAScore - a.channelAScore;
      return b.channelBScore - a.channelBScore;
    });

    const sliced = candidates.slice(0, Math.max(1, topK));
    sliced.forEach((c, idx) => {
      c.finalRank = idx + 1;
    });

    return {
      candidates: sliced,
      possibleDuplicate,
      queryTokenCount: queryTerms.length,
      insufficientContent,
      elapsedMs: Date.now() - start,
    };
  }

  /**
   * Retrieve the Top-K most similar existing items across the entire library (regardless of collection)
   * for high-precision novelty / duplicate / obsolescence auditing during value assessment.
   */
  findSimilarItems(
    item: ItemDocument,
    topK = 8,
    excludeItemKey?: string,
  ): Array<{
    itemKey: string;
    title: string;
    year: string;
    score: number;
    collectionKeys: string[];
  }> {
    const N = this.itemKeyToIdx.size;
    if (N === 0) return [];

    const queryTerms = buildItemTermVector(item);
    if (queryTerms.size === 0) return [];

    const docScores = new Map<number, number>();
    const k1 = 1.5;
    const b = 0.75;

    for (const [term, qWeight] of queryTerms) {
      const postings = this.itemPostings.get(term);
      if (!postings || postings.length === 0) continue;
      if (postings.length > N * 0.6 && N > 50) continue;
      const idf = computeIdf(N, postings.length);
      if (idf <= 0) continue;

      for (const [docIdx, tf] of postings) {
        const meta = this.items[docIdx];
        if (!meta || !meta.key || meta.key === excludeItemKey || meta.key === item.key) continue;
        const denom = tf + k1 * (1 - b + b * (meta.docLength / this.avgItemDocLen));
        const contrib = qWeight * idf * ((tf * (k1 + 1)) / denom);
        docScores.set(docIdx, (docScores.get(docIdx) ?? 0) + contrib);
      }
    }

    if (docScores.size === 0) return [];
    const sorted = Array.from(docScores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, topK);
    const maxScore = sorted[0]?.[1] || 1;

    return sorted.map(([docIdx, raw]) => {
      const meta = this.items[docIdx]!;
      return {
        itemKey: meta.key,
        title: meta.title,
        year: meta.year,
        score: Number((raw / maxScore).toFixed(3)),
        collectionKeys: [...meta.collectionKeys],
      };
    });
  }

  serialize(): SerializedBM25Index {
    return {
      version: 1,
      builtAt: this.builtAt || new Date().toISOString(),
      leafOnly: this.leafOnly,
      collections: Array.from(this.collectionsByKey.values()),
      items: this.items.filter((m) => m.key !== "" && m.docLength > 0),
    };
  }

  deserialize(
    snapshot: SerializedBM25Index,
    rules: TaxonomyRuleSet | null = null,
  ): void {
    if (!snapshot || snapshot.version !== 1) {
      throw new Error("Unsupported BM25 index snapshot version");
    }
    this.leafOnly = snapshot.leafOnly;
    this.rules = rules;
    this.builtAt = snapshot.builtAt;

    this.collectionsByKey.clear();
    for (const c of snapshot.collections) {
      this.collectionsByKey.set(c.key, { ...c });
    }
    this.refreshTargetKeys();

    this.items = [];
    this.itemKeyToIdx.clear();
    this.itemPostings.clear();

    let totalLen = 0;
    for (const meta of snapshot.items) {
      if (!meta.key || meta.docLength <= 0) continue;
      const idx = this.items.length;
      this.items.push(meta);
      this.itemKeyToIdx.set(meta.key, idx);
      totalLen += meta.docLength;
      for (const [term, w] of meta.terms) {
        let list = this.itemPostings.get(term);
        if (!list) {
          list = [];
          this.itemPostings.set(term, list);
        }
        list.push([idx, w]);
      }
    }

    this.avgItemDocLen = this.items.length > 0 ? totalLen / this.items.length : 1;
    this.rebuildCollectionProfiles();
  }

  private refreshTargetKeys(): void {
    const all = Array.from(this.collectionsByKey.values());
    const targets = this.leafOnly ? all.filter((c) => c.isLeaf) : all;
    // Fallback to all collections if leafOnly somehow matches nothing
    this.targetCollectionKeys = (targets.length > 0 ? targets : all).map((c) => c.key);
  }

  private recalculateAvgItemDocLen(): void {
    let sum = 0;
    let count = 0;
    for (const m of this.items) {
      if (m.key && m.docLength > 0) {
        sum += m.docLength;
        count++;
      }
    }
    this.avgItemDocLen = count > 0 ? sum / count : 1;
  }

  /**
   * Build fixed-budget macro-profiles for each target collection:
   * - name (4.0) + parent path (1.2) + taxonomy description (3.5) + Top-120 TF-IDF centroid terms (1.5)
   */
  rebuildCollectionProfiles(): void {
    this.collectionProfiles.clear();
    this.profilePostings.clear();

    // Group item indices by collectionKey
    const memberItemsByCol = new Map<string, IndexedItemMeta[]>();
    for (const key of this.targetCollectionKeys) {
      memberItemsByCol.set(key, []);
    }
    for (const item of this.items) {
      if (!item.key || item.docLength <= 0) continue;
      for (const ck of item.collectionKeys) {
        memberItemsByCol.get(ck)?.push(item);
      }
    }

    const totalItems = Math.max(1, this.itemKeyToIdx.size);
    let totalProfileLen = 0;

    for (const key of this.targetCollectionKeys) {
      const col = this.collectionsByKey.get(key)!;
      const profileVec = new Map<string, number>();

      // 1) Collection name (strongest signal, handles cold-start & small classes)
      const nameTokens = tokenizeWeighted(col.name, { includeEnBigrams: true, maxTokens: 40 });
      mergeWeighted(profileVec, nameTokens, 4.0, 16);

      // 2) Parent path (moderate hierarchical prior)
      const pathParts = col.path.split("/").slice(0, -1).join(" ");
      if (pathParts) {
        const pathTokens = tokenizeWeighted(pathParts, { includeEnBigrams: false, maxTokens: 40 });
        mergeWeighted(profileVec, pathTokens, 1.2, 6);
      }

      // 3) Taxonomy description from user rules (explicit semantic anchors)
      const desc = getTaxonomyDescription(this.rules, key, col.name);
      if (desc) {
        const descTokens = tokenizeWeighted(desc, { includeEnBigrams: true, maxTokens: 160 });
        mergeWeighted(profileVec, descTokens, 3.5, 14);
      }

      // 4) Length-capped Top-120 TF-IDF centroid from member items (prevents 633-item mega-class domination)
      const members = memberItemsByCol.get(key) ?? [];
      col.itemCount = Math.max(col.itemCount, members.length);

      if (members.length > 0) {
        const termAccum = new Map<string, number>();
        const termDocFreqInCol = new Map<string, number>();

        for (const m of members) {
          for (const [term, w] of m.terms) {
            // Sublinear cap per item so one verbose paper cannot dominate a small collection
            termAccum.set(term, (termAccum.get(term) ?? 0) + Math.min(w, 5));
            termDocFreqInCol.set(term, (termDocFreqInCol.get(term) ?? 0) + 1);
          }
        }

        const scoredCentroid: Array<[string, number]> = [];
        for (const [term, sumW] of termAccum) {
          const globalDf = this.itemPostings.get(term)?.length ?? 1;
          const idf = computeIdf(totalItems, globalDf);
          const avgTfInCol = sumW / members.length;
          const coverage = (termDocFreqInCol.get(term) ?? 1) / members.length;
          // Combine average TF, within-collection coverage, and global IDF
          const score = avgTfInCol * (0.4 + 0.6 * Math.sqrt(coverage)) * idf;
          if (score > 0) {
            scoredCentroid.push([term, score]);
          }
        }

        scoredCentroid.sort((a, b) => b[1] - a[1]);
        const topCentroid = scoredCentroid.slice(0, 120);
        const maxScore = topCentroid[0]?.[1] ?? 1;

        for (const [term, sc] of topCentroid) {
          const normalized = (sc / maxScore) * 3.0; // Fixed scale [0, 3.0] regardless of collection size
          const prev = profileVec.get(term) ?? 0;
          profileVec.set(term, prev + normalized * 1.5);
        }
      }

      let docLen = 0;
      for (const [term, w] of profileVec) {
        docLen += w;
        let list = this.profilePostings.get(term);
        if (!list) {
          list = [];
          this.profilePostings.set(term, list);
        }
        list.push([key, w]);
      }

      this.collectionProfiles.set(key, {
        collectionKey: key,
        docLength: Math.max(docLen, 1),
        terms: profileVec,
      });
      totalProfileLen += Math.max(docLen, 1);
    }

    this.avgProfileDocLen =
      this.targetCollectionKeys.length > 0
        ? totalProfileLen / this.targetCollectionKeys.length
        : 1;
  }

  private scoreCollectionProfiles(
    queryTerms: Array<[string, number]>,
  ): Map<string, number> {
    const scores = new Map<string, number>();
    const N = this.targetCollectionKeys.length;
    if (N === 0) return scores;

    const k1 = 1.2;
    const b = 0.5;

    for (const [term, qWeight] of queryTerms) {
      const postings = this.profilePostings.get(term);
      if (!postings || postings.length === 0) continue;

      const idf = computeIdf(N, postings.length);
      if (idf <= 0) continue;

      for (const [colKey, tf] of postings) {
        const profile = this.collectionProfiles.get(colKey);
        if (!profile) continue;
        const denom =
          tf + k1 * (1 - b + b * (profile.docLength / this.avgProfileDocLen));
        const contrib = qWeight * idf * ((tf * (k1 + 1)) / denom);
        scores.set(colKey, (scores.get(colKey) ?? 0) + contrib);
      }
    }

    return scores;
  }

  private scoreItemKnn(
    queryItem: ItemDocument,
    queryTerms: Array<[string, number]>,
    excludeItemKey?: string,
  ): {
    scores: Map<string, number>;
    exemplarsByCol: Map<string, ExemplarMatch[]>;
    possibleDuplicate: DuplicateHint | null;
  } {
    const scores = new Map<string, number>();
    const exemplarsByCol = new Map<string, ExemplarMatch[]>();

    const N = this.itemKeyToIdx.size;
    if (N === 0) {
      return { scores, exemplarsByCol, possibleDuplicate: null };
    }

    const docScores = new Map<number, number>();
    const k1 = 1.5;
    const b = 0.75;

    for (const [term, qWeight] of queryTerms) {
      const postings = this.itemPostings.get(term);
      if (!postings || postings.length === 0) continue;
      // Skip ultra-common terms (>60% of corpus) for speed & precision
      if (postings.length > N * 0.6 && N > 50) continue;

      const idf = computeIdf(N, postings.length);
      if (idf <= 0) continue;

      for (const [docIdx, tf] of postings) {
        const meta = this.items[docIdx];
        if (!meta || !meta.key || meta.key === excludeItemKey) continue;

        const denom =
          tf + k1 * (1 - b + b * (meta.docLength / this.avgItemDocLen));
        const contrib = qWeight * idf * ((tf * (k1 + 1)) / denom);
        docScores.set(docIdx, (docScores.get(docIdx) ?? 0) + contrib);
      }
    }

    if (docScores.size === 0) {
      return { scores, exemplarsByCol, possibleDuplicate: null };
    }

    // Take Top-50 nearest neighbor items so small niche classes are not truncated early
    const topNeighbors = Array.from(docScores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 50);

    const topScore = topNeighbors[0]?.[1] ?? 1;

    // Duplicate hint check among Top-5 neighbors
    let possibleDuplicate: DuplicateHint | null = null;
    const queryDoi = queryItem.doi?.trim().toLowerCase();
    const queryArxiv =
      extractArxivId(queryItem.url) ??
      extractArxivId(queryItem.doi) ??
      extractArxivId(queryItem.title);

    for (const [docIdx] of topNeighbors.slice(0, 5)) {
      const meta = this.items[docIdx]!;
      if (queryDoi && meta.doi && queryDoi === meta.doi) {
        possibleDuplicate = {
          itemKey: meta.key,
          title: meta.title,
          reason: "doi",
          similarity: 1.0,
        };
        break;
      }
      if (queryArxiv && meta.arxivId && queryArxiv === meta.arxivId) {
        possibleDuplicate = {
          itemKey: meta.key,
          title: meta.title,
          reason: "arxiv",
          similarity: 1.0,
        };
        break;
      }
      const titleSim = titleTokenSimilarity(queryItem.title, meta.title);
      if (titleSim >= 0.92 && queryItem.title.trim().length >= 12) {
        possibleDuplicate = {
          itemKey: meta.key,
          title: meta.title,
          reason: "title-similarity",
          similarity: Number(titleSim.toFixed(3)),
        };
        break;
      }
    }

    // Group neighbor hits by collection
    const hitsByCol = new Map<string, Array<{ meta: IndexedItemMeta; normScore: number; rawScore: number }>>();
    for (const [docIdx, rawScore] of topNeighbors) {
      const meta = this.items[docIdx]!;
      const normScore = rawScore / topScore;
      for (const colKey of meta.collectionKeys) {
        let list = hitsByCol.get(colKey);
        if (!list) {
          list = [];
          hitsByCol.set(colKey, list);
        }
        list.push({ meta, normScore, rawScore });
      }
    }

    // Debiased Top-3 weighted exemplar aggregation with gentle class-size damping
    // (Top-3 cap already prevents linear mega-class accumulation, so damping stays mild ~1.1x..1.75x)
    const rankWeights = [1.0, 0.55, 0.3];
    for (const [colKey, hits] of hitsByCol) {
      const col = this.collectionsByKey.get(colKey);
      const colSize = Math.max(1, col?.itemCount ?? 1);

      let weightedSum = 0;
      const topHits = hits.slice(0, 3);
      for (let i = 0; i < topHits.length; i++) {
        weightedSum += (rankWeights[i] ?? 0.1) * topHits[i]!.normScore;
      }

      const damping = 1 + 0.08 * Math.log2(1 + colSize);
      scores.set(colKey, weightedSum / damping);

      exemplarsByCol.set(
        colKey,
        hits.slice(0, 2).map((h) => ({
          itemKey: h.meta.key,
          title: h.meta.title,
          year: h.meta.year,
          score: Number(h.normScore.toFixed(3)),
        })),
      );
    }

    return { scores, exemplarsByCol, possibleDuplicate };
  }
}
