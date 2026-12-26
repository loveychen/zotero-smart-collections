import {
  createEmptyCollectionSpec,
  isCollectionSpecDrifted,
  isCollectionSpecPopulated,
} from "../core/prompt-manager.ts";
import type { CollectionNode, CollectionSpec } from "../core/types.ts";
import type { SmartCollectionsService } from "../service.ts";
import { openBatchDialog } from "./batch-dialog.ts";
import { createSvgIcon, type IconName } from "./icons.ts";
import { openPromptManagerDialog } from "./prompt-manager-dialog.ts";
import { openQuickTriageDialog } from "./quick-triage-dialog.ts";
import { semanticFg, semanticPillStyle, semanticTintBg } from "./theme.ts";

const XHTML_NS = "http://www.w3.org/1999/xhtml";
const CONTAINER_ID = "sc-collection-inspector";

function h<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Record<string, string> = {},
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElementNS(XHTML_NS, tag) as HTMLElementTagNameMap[K];
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, v);
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function linesToArray(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.replace(/^[-*•\s]+/, "").trim())
    .filter(Boolean);
}

function csvToArray(text: string): string[] {
  return text
    .split(/[,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Render rule text with subtle inline code pills for kebab-case collection names
 * and colored lead tags for "主归属：" / "副归属：".
 */
function renderRichRuleText(doc: Document, parent: HTMLElement, text: string): void {
  let rest = text;
  const leadMatch = rest.match(/^(主归属|副归属)\s*[:：]\s*/);
  if (leadMatch) {
    const isPrimary = leadMatch[1] === "主归属";
    parent.appendChild(
      h(
        doc,
        "span",
        {
          style: `display:inline-block;margin-right:5px;padding:0px 5px;border-radius:4px;font-size:10px;font-weight:700;vertical-align:1px;${
            isPrimary
              ? semanticPillStyle("--accent-blue", "#4072e5")
              : semanticPillStyle("--accent-teal", "#59adc4")
          }`,
        },
        leadMatch[1]!,
      ),
    );
    rest = rest.slice(leadMatch[0].length);
  }

  // Highlight kebab-case collection slugs as crisp adaptive inline code badges
  const slugRegex = /\b([a-z0-9]+(?:-[a-z0-9]+){1,6})\b/g;
  let lastIndex = 0;
  for (const match of rest.matchAll(slugRegex)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      parent.appendChild(doc.createTextNode(rest.slice(lastIndex, idx)));
    }
    parent.appendChild(
      h(
        doc,
        "code",
        {
          style: `padding:1px 5px;border-radius:4px;font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:${semanticTintBg(
            "--accent-teal",
            "#59adc4",
            14,
          )};color:${semanticFg("--accent-teal", "#59adc4")};`,
        },
        match[0],
      ),
    );
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < rest.length) {
    parent.appendChild(doc.createTextNode(rest.slice(lastIndex)));
  }
}

interface AttachedWindowState {
  win: any;
  container: HTMLElement;
  messagePane: HTMLElement;
  groupbox: HTMLElement | null;
  observer: MutationObserver | null;
  treeSelectListener: () => void;
  itemsSelectListener: () => void;
  refreshTimer: ReturnType<typeof setTimeout> | null;
  renderedColKey: string | null;
  editMode: boolean;
  dirty: boolean;
  busyKey: string | null;
  statusMessage: string;
}

/**
 * Polished right-pane Collection Knowledge Card & Inline Editor mounted inside
 * Zotero 10's `#zotero-item-message` when a Collection is selected with 0 items selected.
 * - Default mode: clean, airy reading card (summary callout, admission/exclusion lists,
 *   keyword pills, clickable anchor papers).
 * - Edit mode: structured inline form with BM25 characteristic term chips & Save/Verify.
 */
export class CollectionPaneInspectorUI {
  private windows = new Map<any, AttachedWindowState>();
  private unsubscribe: (() => void) | null = null;

  constructor(private service: SmartCollectionsService) {}

  start(): void {
    if (!this.unsubscribe) {
      this.unsubscribe = this.service.subscribe(() => {
        for (const state of this.windows.values()) {
          if (!state.dirty) {
            this.scheduleRefresh(state, true);
          }
        }
      });
    }
  }

  attachWindow(win: any): void {
    if (!win || this.windows.has(win)) return;
    const doc: Document | undefined = win.document;
    if (!doc) return;

    const tryMount = (retriesLeft: number): void => {
      if (this.windows.has(win)) return;
      const messagePane = doc.getElementById("zotero-item-message") as HTMLElement | null;
      const messageBox = doc.getElementById("zotero-item-pane-message-box") as HTMLElement | null;
      const groupbox = doc.getElementById("zotero-item-pane-groupbox") as HTMLElement | null;

      if (!messagePane || !messageBox) {
        if (retriesLeft > 0) {
          win.setTimeout(() => tryMount(retriesLeft - 1), 300);
        }
        return;
      }

      const stale = doc.getElementById(CONTAINER_ID);
      if (stale) stale.remove();

      const container = h(doc, "div", {
        id: CONTAINER_ID,
        style:
          "display:none;flex-direction:column;flex:1 1 auto;height:100%;min-height:0;overflow-y:auto;padding:14px 16px 20px 16px;box-sizing:border-box;gap:12px;font-size:12.5px;line-height:1.55;color:var(--fill-primary, inherit);background:var(--material-sidepane, transparent);",
      });
      messagePane.appendChild(container);

      const state: AttachedWindowState = {
        win,
        container,
        messagePane,
        groupbox,
        observer: null,
        treeSelectListener: () => this.scheduleRefresh(state, false),
        itemsSelectListener: () => this.scheduleRefresh(state, false),
        refreshTimer: null,
        renderedColKey: null,
        editMode: false,
        dirty: false,
        busyKey: null,
        statusMessage: "",
      };

      const observer = new win.MutationObserver(() => {
        this.scheduleRefresh(state, false);
      });
      observer.observe(messageBox, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
      state.observer = observer;

      const colTree = doc.getElementById("zotero-collections-tree");
      const itemsTree = doc.getElementById("zotero-items-tree");
      colTree?.addEventListener("click", state.treeSelectListener);
      colTree?.addEventListener("keyup", state.treeSelectListener);
      itemsTree?.addEventListener("click", state.itemsSelectListener);
      itemsTree?.addEventListener("keyup", state.itemsSelectListener);

      this.windows.set(win, state);
      this.scheduleRefresh(state, true);
    };

    tryMount(15);
  }

  detachWindow(win: any): void {
    const state = this.windows.get(win);
    if (!state) return;

    if (state.refreshTimer) clearTimeout(state.refreshTimer);
    try {
      state.observer?.disconnect();
    } catch {
      // ignore
    }
    try {
      const doc: Document | undefined = win.document;
      const colTree = doc?.getElementById("zotero-collections-tree");
      const itemsTree = doc?.getElementById("zotero-items-tree");
      colTree?.removeEventListener("click", state.treeSelectListener);
      colTree?.removeEventListener("keyup", state.treeSelectListener);
      itemsTree?.removeEventListener("click", state.itemsSelectListener);
      itemsTree?.removeEventListener("keyup", state.itemsSelectListener);
    } catch {
      // ignore
    }
    try {
      if (state.groupbox) state.groupbox.style.display = "";
      state.container.remove();
    } catch {
      // ignore
    }
    this.windows.delete(win);
  }

  shutdown(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    for (const win of Array.from(this.windows.keys())) {
      this.detachWindow(win);
    }
  }

  private scheduleRefresh(state: AttachedWindowState, forceRerender: boolean): void {
    if (state.refreshTimer) clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      this.refreshWindow(state, forceRerender);
    }, 40);
  }

  private refreshWindow(state: AttachedWindowState, forceRerender: boolean): void {
    const zp = state.win.ZoteroPane;
    if (!zp) return;

    let selectedCol: any = null;
    let selectedItemsCount = 0;
    let selectedRowIsCollection = false;

    try {
      selectedCol = zp.getSelectedCollection?.() ?? null;
      const items = zp.getSelectedItems?.() ?? [];
      selectedItemsCount = Array.isArray(items) ? items.length : 0;
      const row = zp.getCollectionTreeRow?.();
      selectedRowIsCollection = Boolean(row?.isCollection?.());
    } catch {
      selectedCol = null;
    }

    const shouldShow =
      Boolean(selectedCol?.key) &&
      selectedRowIsCollection &&
      selectedItemsCount === 0;

    if (!shouldShow) {
      state.container.style.display = "none";
      if (state.groupbox) state.groupbox.style.display = "";
      if (!selectedCol?.key) {
        state.renderedColKey = null;
        state.editMode = false;
        state.dirty = false;
      }
      return;
    }

    if (state.groupbox) state.groupbox.style.display = "none";
    state.container.style.display = "flex";

    const colKey = String(selectedCol.key);
    if (!forceRerender && state.renderedColKey === colKey) {
      return;
    }

    if (state.renderedColKey !== colKey) {
      state.renderedColKey = colKey;
      state.editMode = false;
      state.dirty = false;
      state.statusMessage = "";
    }
    this.renderInspector(state, selectedCol);
  }

  private renderInspector(state: AttachedWindowState, zoteroCol: any): void {
    const doc: Document = state.win.document;
    const container = state.container;
    while (container.firstChild) container.removeChild(container.firstChild);

    const colKey = String(zoteroCol.key);
    const colID = Number(zoteroCol.id);
    const colsSnapshot = this.service.getCollectionsSnapshot();
    const colNode: CollectionNode = colsSnapshot.byKey.get(colKey) ?? {
      id: colID,
      key: colKey,
      name: String(zoteroCol.name ?? colKey),
      parentKey: null,
      path: String(zoteroCol.name ?? colKey),
      depth: 0,
      isLeaf: true,
      itemCount: zoteroCol.getChildItems?.(true, false)?.length ?? 0,
      libraryID: Number(zoteroCol.libraryID ?? Zotero.Libraries.userLibraryID),
    };

    const profile = this.service.getPromptProfile();
    const spec: CollectionSpec = profile.collectionSpecs[colKey]
      ? JSON.parse(JSON.stringify(profile.collectionSpecs[colKey]))
      : createEmptyCollectionSpec();

    const populated = isCollectionSpecPopulated(spec);
    const drifted = isCollectionSpecDrifted(spec, colNode.itemCount);
    const isBusy = state.busyKey === colKey;

    const mkBtn = (
      label: string,
      extraStyle: string,
      disabled = false,
      icon?: IconName,
    ): HTMLButtonElement => {
      const b = h(doc, "button", {
        type: "button",
        style: `display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border-radius:6px;cursor:pointer;font-size:11.5px;white-space:nowrap;transition:opacity 0.15s ease;${extraStyle}`,
      });
      if (icon) b.appendChild(createSvgIcon(doc, icon, 12));
      b.appendChild(doc.createTextNode(label));
      b.disabled = disabled;
      return b;
    };

    // =========================================================================
    // 1. Editorial Header
    // =========================================================================
    const header = h(doc, "div", {
      style:
        "display:flex;flex-direction:column;gap:6px;padding-bottom:10px;border-bottom:1px solid var(--color-border, rgba(128,128,128,0.22));",
    });

    // Breadcrumb ancestors
    const pathParts = colNode.path.split("/");
    if (pathParts.length > 1) {
      header.appendChild(
        h(
          doc,
          "div",
          {
            style:
              "font-size:10.5px;opacity:0.6;word-break:break-all;letter-spacing:0.01em;",
          },
          pathParts.slice(0, -1).join("  ›  "),
        ),
      );
    }

    // Main title + Key
    const titleRow = h(doc, "div", {
      style: "display:flex;align-items:baseline;gap:7px;flex-wrap:wrap;",
    });
    titleRow.appendChild(
      h(
        doc,
        "span",
        {
          style:
            "font-size:16px;font-weight:700;letter-spacing:-0.01em;word-break:break-word;",
        },
        colNode.name,
      ),
    );
    titleRow.appendChild(
      h(
        doc,
        "code",
        {
          style:
            "font-size:10.5px;opacity:0.55;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;",
        },
        colNode.key,
      ),
    );
    header.appendChild(titleRow);

    // Status & metadata pills
    const metaRow = h(doc, "div", {
      style: "display:flex;flex-wrap:wrap;align-items:center;gap:5px;",
    });
    const addPill = (text: string, pillStyle: string): void => {
      metaRow.appendChild(
        h(
          doc,
          "span",
          {
            style: `padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:600;${pillStyle}`,
          },
          text,
        ),
      );
    };
    addPill(
      `${colNode.itemCount} 篇文献`,
      semanticPillStyle("--fill-secondary", "#64748b"),
    );
    addPill(
      colNode.isLeaf ? "标准叶节点" : "导航父容器",
      colNode.isLeaf
        ? semanticPillStyle("--accent-teal", "#59adc4")
        : semanticPillStyle("--tag-purple", "#a28ae5"),
    );
    if (!populated) {
      addPill("未维护", semanticPillStyle("--fill-secondary", "#64748b"));
    } else if (spec.status === "verified") {
      addPill("✓ 已确认", semanticPillStyle("--accent-green", "#39bf68"));
    } else {
      addPill("AI 草稿待审", semanticPillStyle("--accent-yellow", "#faa700"));
    }
    if (drifted) {
      addPill("⚠ 文献增长·建议刷新", semanticPillStyle("--accent-red", "#db2c3a"));
    }
    header.appendChild(metaRow);

    // Compact action toolbar
    const actionsRow = h(doc, "div", {
      style: "display:flex;flex-wrap:wrap;gap:6px;margin-top:2px;",
    });

    const btnToggleEdit = mkBtn(
      state.editMode ? "返回阅读视图" : "编辑档案",
      state.editMode
        ? "border:1px solid var(--color-border, rgba(128,128,128,0.35));background:rgba(128,128,128,0.1);color:inherit;font-weight:600;"
        : "border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;font-weight:600;",
      isBusy,
      state.editMode ? "x" : "edit",
    );
    const btnAI = mkBtn(
      isBusy ? "生成中..." : "AI 生成/刷新",
      "border:1px solid var(--accent-teal, #3B8FA8);background:var(--accent-teal, #3B8FA8);color:#fff;font-weight:600;",
      isBusy,
      "sparkles",
    );
    const btnOrganize = mkBtn(
      "整理此目录",
      "border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;",
      isBusy,
      "folder",
    );
    const btnAssessColVal = mkBtn(
      "评估价值",
      "border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;",
      isBusy,
      "award",
    );
    const btnFullMgr = mkBtn(
      "管理中心",
      "border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;",
      false,
      "sliders",
    );
    const btnQuickTriage = mkBtn(
      "文本快查",
      "border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;",
      false,
      "search",
    );

    btnToggleEdit.addEventListener("click", () => {
      state.editMode = !state.editMode;
      state.dirty = false;
      this.renderInspector(state, zoteroCol);
    });

    const runColdStart = async (useLLM: boolean): Promise<void> => {
      state.busyKey = colKey;
      state.statusMessage = useLLM
        ? "正在读取本目录特征词与代表文献，由 LLM 起草档案与准入规则..."
        : "正在使用本地 BM25/TF-IDF 预填离线档案草稿...";
      this.renderInspector(state, zoteroCol);
      try {
        const drafted = useLLM
          ? await this.service.coldStartCollectionAI(colKey)
          : await this.service.coldStartCollectionOffline(colKey);

        const currentProfile = this.service.getPromptProfile();
        await this.service.savePromptProfile({
          ...currentProfile,
          collectionSpecs: {
            ...currentProfile.collectionSpecs,
            [colKey]: drafted,
          },
        });
        state.dirty = false;
        state.editMode = false;
        state.statusMessage = useLLM
          ? "✓ AI 已生成最新档案草稿，审阅无误后可点击「确认定稿」。"
          : "✓ 本地 BM25 离线草稿已生成。";
      } catch (err) {
        state.statusMessage = `✗ 生成失败：${err instanceof Error ? err.message : String(err)}`;
      } finally {
        state.busyKey = null;
        this.renderInspector(state, zoteroCol);
      }
    };

    btnAI.addEventListener("click", () => void runColdStart(true));

    btnOrganize.addEventListener("click", async () => {
      const itemIDs = await this.service.repo.findTargetItemsForBatch({
        libraryID: colNode.libraryID,
        collections: this.service.getCollectionsSnapshot(),
        leafOnly: this.service.getConfig().leafOnly,
        scope: "collection",
        collectionID: colID,
      });
      if (itemIDs.length === 0) {
        this.service.showToast("Smart Collections", "当前目录没有可整理的常规文献。");
        return;
      }
      openBatchDialog(this.service, {
        title: `整理目录「${colNode.name}」（${itemIDs.length} 篇）`,
        itemIDs,
        defaultForceBM25: false,
      });
    });

    btnAssessColVal.addEventListener("click", async () => {
      const cols = this.service.getCollectionsSnapshot();
      const itemIDs = await this.service.repo.findTargetItemsForBatch({
        libraryID: Zotero.Libraries.userLibraryID,
        collections: cols,
        leafOnly: this.service.getConfig().leafOnly,
        scope: "collection",
        collectionID: colNode.id,
      });
      if (itemIDs.length === 0) {
        this.service.showToast("Smart Collections", "当前目录没有可评估的常规文献。");
        return;
      }
      openBatchDialog(this.service, {
        title: `评估目录「${colNode.name}」学习价值（${itemIDs.length} 篇 · 不改目录）`,
        itemIDs,
        defaultForceBM25: false,
        defaultMode: "value-only",
      });
    });

    btnFullMgr.addEventListener("click", () => {
      openPromptManagerDialog(this.service, {
        initialTab: "collections",
        initialCollectionKey: colKey,
      });
    });

    btnQuickTriage.addEventListener("click", () => {
      openQuickTriageDialog(this.service);
    });

    actionsRow.appendChild(btnToggleEdit);
    actionsRow.appendChild(btnAI);
    if (colNode.itemCount > 0) {
      actionsRow.appendChild(btnOrganize);
      actionsRow.appendChild(btnAssessColVal);
    }
    actionsRow.appendChild(btnQuickTriage);
    actionsRow.appendChild(btnFullMgr);
    header.appendChild(actionsRow);
    container.appendChild(header);

    if (state.statusMessage) {
      container.appendChild(
        h(
          doc,
          "div",
          {
            style: `padding:6px 10px;border-radius:6px;background:${semanticTintBg(
              "--accent-teal",
              "#59adc4",
              12,
            )};font-size:11.5px;`,
          },
          state.statusMessage,
        ),
      );
    }

    // =========================================================================
    // 2A. READING VIEW (Default Beautiful Knowledge Card)
    // =========================================================================
    if (!state.editMode) {
      if (!populated) {
        const emptyCard = h(doc, "div", {
          style:
            "padding:18px 14px;border-radius:10px;border:1px dashed var(--color-border, rgba(128,128,128,0.35));background:rgba(128,128,128,0.03);display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px;",
        });
        emptyCard.appendChild(
          h(
            doc,
            "div",
            { style: "font-weight:700;font-size:13px;" },
            "该目录尚未配置描述与准入规则",
          ),
        );
        emptyCard.appendChild(
          h(
            doc,
            "div",
            { style: "opacity:0.7;font-size:11.5px;max-width:280px;" },
            "配置核心定义、准入与排除规则后，将同时显著提升 BM25 传统检索与 LLM 智能分组的准确度。",
          ),
        );
        const emptyBtns = h(doc, "div", {
          style: "display:flex;gap:6px;flex-wrap:wrap;justify-content:center;",
        });
        const b1 = mkBtn(
          "✦ AI 一键冷启动",
          "border:none;background:#3B8FA8;color:#fff;font-weight:600;",
          isBusy,
        );
        const b2 = mkBtn(
          "本地 BM25 离线预填",
          "border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;",
          isBusy,
        );
        const b3 = mkBtn(
          "✎ 手动编写",
          "border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;",
          false,
        );
        b1.addEventListener("click", () => void runColdStart(true));
        b2.addEventListener("click", () => void runColdStart(false));
        b3.addEventListener("click", () => {
          state.editMode = true;
          this.renderInspector(state, zoteroCol);
        });
        emptyBtns.appendChild(b1);
        emptyBtns.appendChild(b2);
        emptyBtns.appendChild(b3);
        emptyCard.appendChild(emptyBtns);
        container.appendChild(emptyCard);
        return;
      }

      // Summary Callout Card
      if (spec.summary) {
        const sumBox = h(doc, "div", {
          style: `padding:10px 12px;border-radius:8px;border-left:3px solid var(--accent-teal, #59adc4);background:${semanticTintBg(
            "--accent-teal",
            "#59adc4",
            9,
          )};font-size:12.5px;line-height:1.6;`,
        });
        sumBox.appendChild(
          h(
            doc,
            "div",
            {
              style: `font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:${semanticFg(
                "--accent-teal",
                "#59adc4",
              )};margin-bottom:4px;`,
            },
            "核心定位 · Summary",
          ),
        );
        sumBox.appendChild(h(doc, "div", {}, spec.summary));
        container.appendChild(sumBox);
      }

      // Quick Verify banner if still AI draft
      if (spec.status === "ai-draft") {
        const draftBar = h(doc, "div", {
          style:
            "display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 10px;border-radius:7px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.3);font-size:11.5px;",
        });
        draftBar.appendChild(h(doc, "span", {}, "当前为草稿状态，确认无误后可定稿："));
        const btnConfirm = mkBtn(
          "✓ 确认定稿",
          "border:none;background:#16a34a;color:#fff;font-weight:600;padding:3px 9px;",
          false,
        );
        btnConfirm.addEventListener("click", async () => {
          const cur = this.service.getPromptProfile();
          await this.service.savePromptProfile({
            ...cur,
            collectionSpecs: {
              ...cur.collectionSpecs,
              [colKey]: {
                ...spec,
                status: "verified",
                generatedAtItemCount: colNode.itemCount,
                updatedAt: new Date().toISOString(),
              },
            },
          });
          state.statusMessage = "✓ 已确认定稿（Verified）。";
          this.renderInspector(state, zoteroCol);
        });
        draftBar.appendChild(btnConfirm);
        container.appendChild(draftBar);
      }

      // Admission Criteria Section
      if (spec.admissionCriteria.length > 0) {
        const sec = h(doc, "div", {
          style:
            "display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:8px;border:1px solid var(--color-border, rgba(128,128,128,0.22));background:var(--fill-quinary, rgba(128,128,128,0.04));",
        });
        const admTitle = h(doc, "div", {
          style: `font-weight:700;font-size:12px;color:${semanticFg(
            "--accent-green",
            "#39bf68",
          )};display:flex;align-items:center;gap:5px;`,
        });
        admTitle.appendChild(createSvgIcon(doc, "check", 13));
        admTitle.appendChild(doc.createTextNode("准入规则 · Admission Criteria"));
        sec.appendChild(admTitle);
        for (const rule of spec.admissionCriteria) {
          const item = h(doc, "div", {
            style: "display:flex;align-items:flex-start;gap:7px;font-size:12px;line-height:1.55;",
          });
          item.appendChild(
            h(
              doc,
              "span",
              {
                style:
                  "width:6px;height:6px;border-radius:999px;background:var(--accent-green, #39bf68);margin-top:7px;flex-shrink:0;",
              },
              "",
            ),
          );
          const body = h(doc, "div", { style: "flex:1;" });
          renderRichRuleText(doc, body, rule);
          item.appendChild(body);
          sec.appendChild(item);
        }
        container.appendChild(sec);
      }

      // Exclusion Criteria Section
      if (spec.exclusionCriteria.length > 0) {
        const sec = h(doc, "div", {
          style: `display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:8px;border:1px solid var(--color-border, rgba(128,128,128,0.22));background:${semanticTintBg(
            "--accent-red",
            "#db2c3a",
            5,
          )};`,
        });
        const excTitle = h(doc, "div", {
          style: `font-weight:700;font-size:12px;color:${semanticFg(
            "--accent-red",
            "#db2c3a",
          )};display:flex;align-items:center;gap:5px;`,
        });
        excTitle.appendChild(createSvgIcon(doc, "x", 13));
        excTitle.appendChild(doc.createTextNode("排除边界 · Exclusion Criteria"));
        sec.appendChild(excTitle);
        for (const rule of spec.exclusionCriteria) {
          const item = h(doc, "div", {
            style: "display:flex;align-items:flex-start;gap:7px;font-size:12px;line-height:1.55;",
          });
          item.appendChild(
            h(
              doc,
              "span",
              {
                style:
                  "width:6px;height:6px;border-radius:999px;background:var(--accent-red, #db2c3a);margin-top:7px;flex-shrink:0;",
              },
              "",
            ),
          );
          const body = h(doc, "div", { style: "flex:1;" });
          renderRichRuleText(doc, body, rule);
          item.appendChild(body);
          sec.appendChild(item);
        }
        container.appendChild(sec);
      }

      // Keywords Pill Cloud
      if (spec.keywords.length > 0) {
        const sec = h(doc, "div", {
          style: "display:flex;flex-direction:column;gap:6px;",
        });
        sec.appendChild(
          h(
            doc,
            "div",
            { style: "font-weight:700;font-size:11.5px;opacity:0.8;" },
            "核心术语与检索关键词",
          ),
        );
        const cloud = h(doc, "div", {
          style: "display:flex;flex-wrap:wrap;gap:5px;",
        });
        for (const kw of spec.keywords) {
          cloud.appendChild(
            h(
              doc,
              "span",
              {
                style:
                  "padding:2px 9px;border-radius:999px;font-size:11px;border:1px solid var(--color-border, rgba(128,128,128,0.28));background:var(--material-mix-quinary, rgba(128,128,128,0.06));",
              },
              kw,
            ),
          );
        }
        sec.appendChild(cloud);
        container.appendChild(sec);
      }

      // Representative Anchor Papers
      if (spec.anchorItems.length > 0) {
        const sec = h(doc, "div", {
          style: "display:flex;flex-direction:column;gap:5px;",
        });
        sec.appendChild(
          h(
            doc,
            "div",
            { style: "font-weight:700;font-size:11.5px;opacity:0.8;" },
            "本目录中心标杆文献（点击定位）",
          ),
        );
        for (const a of spec.anchorItems) {
          const card = h(doc, "a", {
            href: "#",
            style:
              "display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:7px;border:1px solid var(--color-border, rgba(128,128,128,0.22));background:var(--material-mix-quinary, rgba(128,128,128,0.03));color:inherit;text-decoration:none;cursor:pointer;",
          });
          if (a.year) {
            card.appendChild(
              h(
                doc,
                "span",
                {
                  style: `padding:1px 5px;border-radius:4px;font-size:10px;font-weight:700;${semanticPillStyle(
                    "--accent-teal",
                    "#59adc4",
                  )}flex-shrink:0;`,
                },
                a.year,
              ),
            );
          }
          card.appendChild(
            h(
              doc,
              "span",
              {
                style:
                  "flex:1;font-size:11.5px;line-height:1.4;word-break:break-word;",
              },
              a.title,
            ),
          );
          const arrow = createSvgIcon(doc, "arrowRight", 12);
          arrow.style.opacity = "0.45";
          card.appendChild(arrow);
          card.addEventListener("click", (ev) => {
            ev.preventDefault();
            try {
              const target = Zotero.Items.getByLibraryAndKey(colNode.libraryID, a.itemKey);
              if (target) void state.win.ZoteroPane?.selectItem(target.id);
            } catch {
              // ignore
            }
          });
          sec.appendChild(card);
        }
        container.appendChild(sec);
      }

      return;
    }

    // =========================================================================
    // 2B. INLINE EDIT MODE
    // =========================================================================
    const fieldStyle =
      "width:100%;box-sizing:border-box;padding:7px 9px;border-radius:6px;border:1px solid var(--color-border, rgba(128,128,128,0.35));background:var(--material-mix-quinary, rgba(128,128,128,0.05));color:inherit;font-family:inherit;font-size:12px;line-height:1.45;resize:vertical;";

    const addField = (label: string, hintText: string, ctrl: HTMLElement): void => {
      const wrap = h(doc, "div", { style: "display:flex;flex-direction:column;gap:3px;" });
      wrap.appendChild(h(doc, "div", { style: "font-weight:700;font-size:12px;" }, label));
      if (hintText) {
        wrap.appendChild(h(doc, "div", { style: "opacity:0.65;font-size:10.5px;" }, hintText));
      }
      wrap.appendChild(ctrl);
      container.appendChild(wrap);
    };

    const taSummary = h(doc, "textarea", {
      rows: "3",
      placeholder: "用 1–2 句话定义该目录的核心定位...",
      style: fieldStyle,
    });
    taSummary.value = spec.summary;

    const taAdmissions = h(doc, "textarea", {
      rows: "4",
      placeholder: "每行一条准入规则（支持以「主归属：」「副归属：」开头）...",
      style: fieldStyle,
    });
    taAdmissions.value = spec.admissionCriteria.join("\n");

    const taExclusions = h(doc, "textarea", {
      rows: "3",
      placeholder: "每行一条排除边界（仅传 LLM，不污染 BM25 正向检索）...",
      style: fieldStyle,
    });
    taExclusions.value = spec.exclusionCriteria.join("\n");

    const inpKeywords = h(doc, "input", {
      type: "text",
      placeholder: "逗号分隔关键词 / 术语缩写",
      style: fieldStyle,
    });
    inpKeywords.value = spec.keywords.join(", ");

    addField("核心定位（Summary）", "", taSummary);
    addField("准入规则（Admission Criteria）", "每行一条 · 正向驱动 BM25 与 LLM", taAdmissions);
    addField("排除边界（Exclusion Criteria）", "每行一条 · 仅传 LLM 拦截错分", taExclusions);
    addField("核心关键词（Keywords）", "", inpKeywords);

    const statusLine = h(doc, "div", { style: "font-size:11px;opacity:0.78;" }, "");
    const markDirty = (): void => {
      state.dirty = true;
      statusLine.textContent = "有未保存修改...";
    };
    for (const el of [taSummary, taAdmissions, taExclusions, inpKeywords]) {
      el.addEventListener("input", markDirty);
    }

    // BM25 quick-add keyword chips
    const topTerms = this.service.engine.getCollectionCharacteristicTerms(colKey, 8);
    if (topTerms.length > 0) {
      const termsRow = h(doc, "div", {
        style: "display:flex;flex-wrap:wrap;align-items:center;gap:4px;font-size:11px;",
      });
      termsRow.appendChild(h(doc, "span", { style: "opacity:0.75;" }, "BM25 高频词："));
      for (const term of topTerms) {
        const chip = mkBtn(
          `+ ${term}`,
          "padding:1px 6px;border-radius:999px;font-size:10.5px;border:1px solid var(--color-border, rgba(128,128,128,0.3));background:transparent;color:inherit;",
          false,
        );
        chip.addEventListener("click", () => {
          const cur = csvToArray(inpKeywords.value);
          if (!cur.some((k) => k.toLowerCase() === term.toLowerCase())) {
            cur.push(term);
            inpKeywords.value = cur.join(", ");
            markDirty();
          }
        });
        termsRow.appendChild(chip);
      }
      container.appendChild(termsRow);
    }

    const editFooter = h(doc, "div", {
      style:
        "display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding-top:8px;border-top:1px solid var(--color-border, rgba(128,128,128,0.22));",
    });

    const btnSaveVerified = mkBtn(
      "✓ 保存并确认 (Verified)",
      "border:none;background:#16a34a;color:#fff;font-weight:600;padding:5px 12px;",
      isBusy,
    );
    const btnSaveDraft = mkBtn(
      "仅保存草稿",
      "border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;padding:5px 10px;",
      isBusy,
    );
    const btnOffline = mkBtn(
      "BM25 离线预填",
      "border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;padding:5px 10px;",
      isBusy,
    );
    const btnCancel = mkBtn(
      "取消",
      "border:1px solid var(--color-border, rgba(128,128,128,0.3));background:transparent;color:inherit;padding:5px 10px;",
      false,
    );

    const persistFromForm = async (status: "verified" | "ai-draft"): Promise<void> => {
      const currentProfile = this.service.getPromptProfile();
      const summary = taSummary.value.trim();
      const admissionCriteria = linesToArray(taAdmissions.value);
      const exclusionCriteria = linesToArray(taExclusions.value);
      const keywords = csvToArray(inpKeywords.value);
      const hasContent = Boolean(summary || admissionCriteria.length > 0 || keywords.length > 0);

      const nextSpecs = { ...currentProfile.collectionSpecs };
      if (!hasContent && spec.anchorItems.length === 0) {
        delete nextSpecs[colKey];
      } else {
        nextSpecs[colKey] = {
          summary,
          admissionCriteria,
          exclusionCriteria,
          keywords,
          anchorItems:
            spec.anchorItems.length > 0
              ? spec.anchorItems
              : this.service.engine.getCollectionRepresentativeAnchors(colKey, 3),
          status: hasContent ? status : "empty",
          generatedAtItemCount:
            status === "verified"
              ? colNode.itemCount
              : spec.generatedAtItemCount ?? colNode.itemCount,
          updatedAt: new Date().toISOString(),
        };
      }

      state.dirty = false;
      state.editMode = false;
      state.statusMessage =
        status === "verified"
          ? "✓ 已保存并确认（Verified），并同步刷新本地 BM25 画像。"
          : "✓ 已保存草稿并同步刷新本地 BM25 画像。";
      await this.service.savePromptProfile({
        ...currentProfile,
        collectionSpecs: nextSpecs,
      });
      this.renderInspector(state, zoteroCol);
    };

    btnSaveVerified.addEventListener("click", () => void persistFromForm("verified"));
    btnSaveDraft.addEventListener("click", () => void persistFromForm("ai-draft"));
    btnOffline.addEventListener("click", () => void runColdStart(false));
    btnCancel.addEventListener("click", () => {
      state.dirty = false;
      state.editMode = false;
      this.renderInspector(state, zoteroCol);
    });

    editFooter.appendChild(btnSaveVerified);
    editFooter.appendChild(btnSaveDraft);
    editFooter.appendChild(btnOffline);
    editFooter.appendChild(btnCancel);
    container.appendChild(editFooter);
    container.appendChild(statusLine);
  }
}
