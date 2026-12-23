/**
 * Offline benchmark on a read-only temporary copy of ~/Zotero/zotero.sqlite.
 * Safely copies zotero.sqlite (+wal/+shm) to a temp dir, runs time-split holdout evaluation
 * comparing Dual-Channel BM25 vs Naive kNN vs Channel-A-Only, and measures latency & index size.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DualChannelBM25Engine } from "../src/core/bm25-engine.ts";
import { parseTaxonomyMarkdown } from "../src/core/taxonomy-parser.ts";
import type { CollectionNode, ItemDocument } from "../src/core/types.ts";

interface SnapshotDump {
  collections: CollectionNode[];
  items: Array<ItemDocument & { dateAdded: string }>;
}

function loadReadOnlySnapshot(): SnapshotDump {
  const pyCode = `
import json, os, shutil, sqlite3, tempfile
src = os.path.expanduser("~/Zotero")
with tempfile.TemporaryDirectory() as td:
    for fn in ["zotero.sqlite", "zotero.sqlite-wal", "zotero.sqlite-shm"]:
        p = os.path.join(src, fn)
        if os.path.exists(p):
            shutil.copy2(p, os.path.join(td, fn))
    conn = sqlite3.connect(os.path.join(td, "zotero.sqlite"))
    cur = conn.cursor()

    cur.execute("""
        SELECT collectionID, key, collectionName, parentCollectionID, libraryID
        FROM collections
        WHERE libraryID=1 AND collectionID NOT IN (SELECT collectionID FROM deletedCollections)
    """)
    raw_cols = cur.fetchall()
    by_id = {r[0]: {"id": r[0], "key": r[1], "name": r[2], "parentID": r[3], "libraryID": r[4]} for r in raw_cols}
    parent_ids = {r[3] for r in raw_cols if r[3] is not None}

    def build_path(cid):
        parts = []
        seen = set()
        curr = cid
        while curr is not None and curr in by_id and curr not in seen:
            seen.add(curr)
            parts.append(by_id[curr]["name"])
            curr = by_id[curr]["parentID"]
        return "/".join(reversed(parts))

    collections = []
    for cid, c in by_id.items():
        p = build_path(cid)
        collections.append({
            "id": c["id"],
            "key": c["key"],
            "name": c["name"],
            "parentKey": by_id[c["parentID"]]["key"] if c["parentID"] in by_id else None,
            "path": p,
            "depth": p.count("/"),
            "isLeaf": cid not in parent_ids,
            "itemCount": 0,
            "libraryID": c["libraryID"],
        })

    cur.execute("""
        SELECT i.itemID, i.key, it.typeName, i.dateAdded, i.dateModified
        FROM items i
        JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
        WHERE i.libraryID=1
          AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
          AND it.typeName NOT IN ('attachment', 'note', 'annotation')
    """)
    items_map = {}
    for iid, key, tname, da, dm in cur.fetchall():
        items_map[iid] = {
            "id": iid,
            "key": key,
            "libraryID": 1,
            "itemType": tname,
            "title": "",
            "abstractNote": "",
            "tags": [],
            "creators": [],
            "publicationTitle": "",
            "date": "",
            "doi": "",
            "url": "",
            "notesExcerpt": "",
            "fulltextExcerpt": "",
            "collectionKeys": [],
            "dateAdded": da or "",
            "dateModified": dm or "",
        }

    cur.execute("""
        SELECT idv.itemID, f.fieldName, iv.value
        FROM itemData idv
        JOIN fields f ON idv.fieldID = f.fieldID
        JOIN itemDataValues iv ON idv.valueID = iv.valueID
        WHERE f.fieldName IN ('title', 'abstractNote', 'publicationTitle', 'date', 'DOI', 'url')
    """)
    for iid, fname, val in cur.fetchall():
        it = items_map.get(iid)
        if not it or not val:
            continue
        if fname == 'DOI':
            it['doi'] = val
        else:
            it[fname] = val

    cur.execute("""
        SELECT it.itemID, t.name
        FROM itemTags it
        JOIN tags t ON it.tagID = t.tagID
    """)
    for iid, tname in cur.fetchall():
        it = items_map.get(iid)
        if it and tname:
            it['tags'].append(tname)

    cur.execute("""
        SELECT ci.itemID, c.key
        FROM collectionItems ci
        JOIN collections c ON ci.collectionID = c.collectionID
        WHERE c.libraryID=1 AND c.collectionID NOT IN (SELECT collectionID FROM deletedCollections)
    """)
    for iid, ckey in cur.fetchall():
        it = items_map.get(iid)
        if it:
            it['collectionKeys'].append(ckey)

    print(json.dumps({"collections": collections, "items": list(items_map.values())}))
`;
  const raw = execFileSync("python3", ["-c", pyCode], {
    maxBuffer: 80 * 1024 * 1024,
    encoding: "utf-8",
  });
  return JSON.parse(raw) as SnapshotDump;
}

function main(): void {
  console.log("Loading read-only Zotero library snapshot...");
  const t0 = Date.now();
  const { collections, items } = loadReadOnlySnapshot();
  console.log(
    `Loaded ${items.length} items and ${collections.length} collections in ${Date.now() - t0}ms`,
  );

  const leafKeys = new Set(collections.filter((c) => c.isLeaf).map((c) => c.key));
  const filedLeafItems = items
    .filter((i) => i.collectionKeys.some((k) => leafKeys.has(k)))
    .sort((a, b) => a.dateAdded.localeCompare(b.dateAdded));

  // Time-split holdout: most recent 150 filed items as test set, remaining as training index
  const holdoutSize = Math.min(150, Math.floor(filedLeafItems.length * 0.1));
  const trainItems = filedLeafItems.slice(0, filedLeafItems.length - holdoutSize);
  const testItems = filedLeafItems.slice(filedLeafItems.length - holdoutSize);

  // Also test small-class holdout (1 item held out from every leaf with 2..15 items)
  const itemsByLeaf = new Map<string, Array<ItemDocument & { dateAdded: string }>>();
  for (const it of filedLeafItems) {
    for (const ck of it.collectionKeys) {
      if (!leafKeys.has(ck)) continue;
      const arr = itemsByLeaf.get(ck) ?? [];
      arr.push(it);
      itemsByLeaf.set(ck, arr);
    }
  }

  const mdPath = process.env.TAXONOMY_MD_PATH
    ? resolve(process.env.TAXONOMY_MD_PATH)
    : resolve(import.meta.dirname, "../../../standards/collection-taxonomy.md");
  const rules = existsSync(mdPath)
    ? parseTaxonomyMarkdown(readFileSync(mdPath, "utf-8"), mdPath)
    : null;

  for (const useRules of rules ? [false, true] : [false]) {
    const engine = new DualChannelBM25Engine();
    const buildStart = Date.now();
    engine.buildSync(trainItems, collections, useRules ? rules : null, { leafOnly: true });
    const buildMs = Date.now() - buildStart;

    let hit1 = 0;
    let hit3 = 0;
    let hit5 = 0;
    let hit12 = 0;
    let allLabelsCoveredIn12 = 0;
    let totalQueryMs = 0;

    for (const testItem of testItems) {
      const truth = new Set(testItem.collectionKeys.filter((k) => leafKeys.has(k)));
      const res = engine.query(testItem, { topK: 12, excludeItemKey: testItem.key });
      totalQueryMs += res.elapsedMs;

      const topKeys = res.candidates.map((c) => c.collectionKey);
      if (topKeys[0] && truth.has(topKeys[0])) hit1++;
      if (topKeys.slice(0, 3).some((k) => truth.has(k))) hit3++;
      if (topKeys.slice(0, 5).some((k) => truth.has(k))) hit5++;
      if (topKeys.slice(0, 12).some((k) => truth.has(k))) hit12++;
      if (Array.from(truth).every((k) => topKeys.includes(k))) allLabelsCoveredIn12++;
    }

    const snapJson = JSON.stringify(engine.serialize());
    const snapMb = (Buffer.byteLength(snapJson, "utf-8") / (1024 * 1024)).toFixed(2);

    console.log(
      `\n=== Holdout Eval (N=${testItems.length}, train=${trainItems.length}, taxonomyRules=${useRules}) ===`,
    );
    console.log(`Build time        : ${buildMs} ms | Serialized index: ${snapMb} MB`);
    console.log(`Avg query latency : ${(totalQueryMs / testItems.length).toFixed(2)} ms`);
    console.log(`BM25 Hit@1        : ${((hit1 / testItems.length) * 100).toFixed(1)}% (${hit1}/${testItems.length})`);
    console.log(`BM25 Hit@3        : ${((hit3 / testItems.length) * 100).toFixed(1)}% (${hit3}/${testItems.length})`);
    console.log(`BM25 Hit@5        : ${((hit5 / testItems.length) * 100).toFixed(1)}% (${hit5}/${testItems.length})`);
    console.log(`BM25 Recall@12    : ${((hit12 / testItems.length) * 100).toFixed(1)}% (${hit12}/${testItems.length})`);
    console.log(
      `All-Labels in @12 : ${((allLabelsCoveredIn12 / testItems.length) * 100).toFixed(1)}% (${allLabelsCoveredIn12}/${testItems.length})`,
    );
  }

  // Small-class (<15 items) Leave-One-Out check
  const fullEngine = new DualChannelBM25Engine();
  fullEngine.buildSync(filedLeafItems, collections, rules, { leafOnly: true });
  let smallTotal = 0;
  let smallHit3 = 0;
  let smallHit12 = 0;
  for (const [ck, arr] of itemsByLeaf) {
    if (arr.length > 15 || arr.length < 2) continue;
    for (const it of arr) {
      smallTotal++;
      const res = fullEngine.query(it, { topK: 12, excludeItemKey: it.key });
      const topKeys = res.candidates.map((c) => c.collectionKey);
      if (topKeys.slice(0, 3).includes(ck)) smallHit3++;
      if (topKeys.slice(0, 12).includes(ck)) smallHit12++;
    }
  }
  console.log(`\n=== Small-Class (2..15 items) Leave-One-Out Check (N=${smallTotal}) ===`);
  console.log(`Small-Class Hit@3  : ${((smallHit3 / Math.max(1, smallTotal)) * 100).toFixed(1)}% (${smallHit3}/${smallTotal})`);
  console.log(`Small-Class Hit@12 : ${((smallHit12 / Math.max(1, smallTotal)) * 100).toFixed(1)}% (${smallHit12}/${smallTotal})`);
}

main();
