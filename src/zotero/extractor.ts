import type { ItemDocument } from "../core/types.ts";

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Smart head + tail excerpt that captures abstract/intro AND conclusion
 * while skipping trailing References / Bibliography sections.
 */
export function buildSmartFulltextExcerpt(rawText: string, maxChars = 5000): string {
  const cleaned = rawText.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;

  // Strip trailing References section if found after the first 25% of the document
  let body = cleaned;
  const searchStart = Math.floor(cleaned.length * 0.25);
  const refMatch = cleaned
    .slice(searchStart)
    .search(/\n\s*(?:References|Bibliography|参考文献)\s*\n/i);
  if (refMatch !== -1) {
    body = cleaned.slice(0, searchStart + refMatch).trim();
  }

  if (body.length <= maxChars) return body;

  const headChars = Math.floor(maxChars * 0.7);
  const tailChars = maxChars - headChars - 20;
  return `${body.slice(0, headChars).trim()}\n\n[...]\n\n${body.slice(-tailChars).trim()}`;
}

async function readAttachmentFulltext(
  attachment: any,
  maxChars: number,
  triggerIndexingIfMissing: boolean,
): Promise<string> {
  try {
    if (!attachment || !attachment.isAttachment?.()) return "";
    const contentType = String(attachment.attachmentContentType ?? "").toLowerCase();
    const isPdf = contentType.includes("pdf");
    const isHtml = contentType.includes("html");
    const isText = contentType.includes("text/plain") || contentType.includes("markdown");
    if (!isPdf && !isHtml && !isText) return "";

    // 1) Try reading Zotero's fulltext cache file (.zotero-ft-cache)
    const tryReadCache = async (): Promise<string> => {
      try {
        const cacheFile = Zotero.Fulltext.getItemCacheFile(attachment.id);
        if (cacheFile && (await IOUtils.exists(cacheFile.path))) {
          return await IOUtils.readUTF8(cacheFile.path);
        }
      } catch {
        // Fallback below
      }
      return "";
    };

    let text = await tryReadCache();

    // 2) If missing and allowed, request Zotero to index this attachment (bounded)
    if (!text && triggerIndexingIfMissing && isPdf) {
      try {
        const state = await Zotero.Fulltext.getIndexedState(attachment.id);
        if (state === Zotero.Fulltext.INDEX_STATE_UNINDEXED) {
          await Promise.race([
            Zotero.Fulltext.indexItems([attachment.id]),
            new Promise((resolve) => setTimeout(resolve, 6000)),
          ]);
          text = await tryReadCache();
        }
      } catch {
        // Ignore indexing timeout/errors; fallback gracefully
      }
    }

    // 3) For HTML or plain text attachments without .zotero-ft-cache, read local file directly
    if (!text && (isHtml || isText)) {
      try {
        const filePath = await attachment.getFilePathAsync();
        if (filePath && (await IOUtils.exists(filePath))) {
          const raw = await IOUtils.readUTF8(filePath);
          text = isHtml ? stripHtml(raw.slice(0, 120000)) : raw;
        }
      } catch {
        // Ignore unreadable files
      }
    }

    return text ? buildSmartFulltextExcerpt(text, maxChars) : "";
  } catch {
    return "";
  }
}

export async function extractItemDocument(
  zoteroItem: any,
  collectionIdToKey: Map<number, string>,
  options: {
    includeFulltext?: boolean;
    includeNotes?: boolean;
    triggerIndexingIfMissing?: boolean;
    fulltextMaxChars?: number;
  } = {},
): Promise<ItemDocument> {
  const {
    includeFulltext = true,
    includeNotes = true,
    triggerIndexingIfMissing = false,
    fulltextMaxChars = 5000,
  } = options;

  const creators: string[] = [];
  try {
    const rawCreators = zoteroItem.getCreators?.() ?? [];
    for (const c of rawCreators) {
      const name = [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.name || "";
      if (name) creators.push(name);
    }
  } catch {
    // ignore
  }

  const tags: string[] = [];
  try {
    const rawTags = zoteroItem.getTags?.() ?? [];
    for (const t of rawTags) {
      if (t?.tag) tags.push(String(t.tag));
    }
  } catch {
    // ignore
  }

  const collectionKeys: string[] = [];
  try {
    const colIDs: number[] = zoteroItem.getCollections?.() ?? [];
    for (const cid of colIDs) {
      const key = collectionIdToKey.get(cid);
      if (key) collectionKeys.push(key);
    }
  } catch {
    // ignore
  }

  let notesExcerpt = "";
  if (includeNotes) {
    try {
      const noteIDs: number[] = zoteroItem.getNotes?.() ?? [];
      if (noteIDs.length > 0) {
        const noteItems = await Zotero.Items.getAsync(noteIDs.slice(0, 3));
        const parts: string[] = [];
        for (const n of noteItems) {
          const cleaned = stripHtml(String(n.getNote?.() ?? ""));
          if (cleaned) parts.push(cleaned);
        }
        notesExcerpt = parts.join("\n").slice(0, 800);
      }
    } catch {
      // ignore
    }
  }

  let fulltextExcerpt = "";
  if (includeFulltext) {
    try {
      const attIDs: number[] = zoteroItem.getAttachments?.() ?? [];
      if (attIDs.length > 0) {
        const atts = await Zotero.Items.getAsync(attIDs.slice(0, 5));
        // Prefer PDF first, then HTML/text
        atts.sort((a: any, b: any) => {
          const aPdf = String(a.attachmentContentType ?? "").includes("pdf") ? 0 : 1;
          const bPdf = String(b.attachmentContentType ?? "").includes("pdf") ? 0 : 1;
          return aPdf - bPdf;
        });
        for (const att of atts) {
          const txt = await readAttachmentFulltext(
            att,
            fulltextMaxChars,
            triggerIndexingIfMissing,
          );
          if (txt && txt.length >= 80) {
            fulltextExcerpt = txt;
            break;
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const getField = (name: string): string => {
    try {
      return String(zoteroItem.getField(name, false, true) ?? "").trim();
    } catch {
      return "";
    }
  };

  return {
    id: Number(zoteroItem.id),
    key: String(zoteroItem.key),
    libraryID: Number(zoteroItem.libraryID),
    itemType: String(zoteroItem.itemType ?? "document"),
    title: getField("title"),
    abstractNote: getField("abstractNote"),
    tags,
    creators,
    publicationTitle: getField("publicationTitle") || getField("websiteTitle") || getField("blogTitle"),
    date: getField("date"),
    doi: getField("DOI") || undefined,
    url: getField("url") || undefined,
    notesExcerpt,
    fulltextExcerpt,
    collectionKeys,
    dateModified: String(zoteroItem.dateModified ?? ""),
  };
}
