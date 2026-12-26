import { VALUE_TIER_V2_META } from "../core/value-v2.ts";
import type {
  CandidateScore,
  CollectionNode,
  RecommendationResult,
  SelectedCollection,
} from "../core/types.ts";
import type { SmartCollectionsService } from "../service.ts";
import { createSvgIcon } from "./icons.ts";
import { openPromptManagerDialog } from "./prompt-manager-dialog.ts";
import { openQuickTriageDialog } from "./quick-triage-dialog.ts";
import { semanticFg, semanticPillStyle, semanticTintBg } from "./theme.ts";
import { renderLearningValueCard } from "./value-card.ts";

const XHTML_NS = "http://www.w3.org/1999/xhtml";

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Record<string, string> = {},
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElementNS(XHTML_NS, tag) as HTMLElementTagNameMap[K];
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, v);
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

interface TrackedSection {
  body: HTMLElement;
  getItem: () => any;
  setSectionSummary?: (summary: string) => void;
}

/**
 * Right-pane Smart Collections section for a selected Item.
 * - Instantly previews dual-channel BM25 recommendations (~10ms, zero API cost) on item selection;
 * - Clearly separates "Already Added" collections vs "Recommended to Add" collections vs "Non-leaf Stranded";
 * - Supports one-click per-collection `+ 加入` / `× 移出`, one-click LLM deep reranking, batch apply, and Undo.
 */
export class ItemPaneSectionUI {
  private sectionID: string | null = null;
  private activeBodies = new Set<TrackedSection>();
  private unsubscribe: (() => void) | null = null;
  private loadingKeys = new Set<string>();
  private valueLoadingKeys = new Set<string>();
  private valueStageByKey = new Map<string, string>();
  private autoTriggeredKeys = new Set<string>();

  constructor(
    private pluginID: string,
    private service: SmartCollectionsService,
  ) {}

  register(): void {
    if (this.sectionID) return;

    this.unsubscribe = this.service.subscribe((changedKey) => {
      for (const entry of this.activeBodies) {
        const item = entry.getItem();
        if (!item) continue;
        if (!changedKey || String(item.key) === changedKey) {
          this.renderBody(entry.body, item, entry.setSectionSummary);
        }
      }
    });

    this.sectionID = Zotero.ItemPaneManager.registerSection({
      paneID: "smart-collections-item-pane",
      pluginID: this.pluginID,
      header: {
        l10nID: "sc-pane-header",
        icon: "chrome://smart-collections/content/icons/icon-16.svg",
      },
      sidenav: {
        l10nID: "sc-pane-sidenav",
        icon: "chrome://smart-collections/content/icons/icon-20.svg",
      },
      onInit: ({ body }: { body: HTMLElement }) => {
        body.style.padding = "6px 2px";
      },
      onItemChange: ({
        item,
        setEnabled,
        setSectionSummary,
      }: {
        item: any;
        setEnabled: (enabled: boolean) => void;
        setSectionSummary?: (summary: string) => void;
      }) => {
        const enabled = Boolean(item && item.isRegularItem?.() && !item.deleted);
        setEnabled(enabled);
        if (enabled && setSectionSummary) {
          this.updateCollapsedSummary(item, setSectionSummary);
        }
      },
      onRender: ({
        body,
        item,
        setSectionSummary,
      }: {
        body: HTMLElement;
        item: any;
        setSectionSummary?: (summary: string) => void;
      }) => {
        for (const existing of Array.from(this.activeBodies)) {
          if (existing.body === body) this.activeBodies.delete(existing);
        }
        this.activeBodies.add({ body, getItem: () => item, setSectionSummary });
        this.renderBody(body, item, setSectionSummary);
      },
    });
  }

  unregister(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.activeBodies.clear();
    if (this.sectionID) {
      try {
        Zotero.ItemPaneManager.unregisterSection(this.sectionID);
      } catch {
        // ignore
      }
      this.sectionID = null;
    }
  }

  private getLiveCurrentCollections(item: any): {
    currentNodes: CollectionNode[];
    currentKeySet: Set<string>;
  } {
    const cols = this.service.getCollectionsSnapshot();
    const currentNodes: CollectionNode[] = [];
    const currentKeySet = new Set<string>();
    try {
      const colIDs: number[] = item.getCollections?.() ?? [];
      for (const cid of colIDs) {
        const key = cols.idToKey.get(Number(cid));
        if (!key) continue;
        const node = cols.byKey.get(key);
        if (node) {
          currentNodes.push(node);
          currentKeySet.add(key);
        }
      }
    } catch {
      // ignore
    }
    return { currentNodes, currentKeySet };
  }

  private resolveRecommendation(item: any): {
    rec: RecommendationResult | null;
    isLivePreview: boolean;
  } {
    const itemKey = String(item.key);
    const cached = this.service.getCachedRecommendation(itemKey);
    if (cached) {
      return { rec: cached, isLivePreview: false };
    }
    const livePreview = this.service.previewBM25ForItemSync(item);
    return { rec: livePreview, isLivePreview: Boolean(livePreview) };
  }

  private isLLMConfigured(): boolean {
    const cfg = this.service.getConfig();
    return (
      Boolean(cfg.llmBaseUrl.trim()) &&
      Boolean(cfg.llmModel.trim()) &&
      (cfg.llmPreset === "ollama" || Boolean(cfg.llmApiKey.trim()))
    );
  }

  private updateCollapsedSummary(
    item: any,
    setSectionSummary?: (summary: string) => void,
  ): void {
    if (!setSectionSummary) return;
    try {
      const { currentNodes, currentKeySet } = this.getLiveCurrentCollections(item);
      const { rec, isLivePreview } = this.resolveRecommendation(item);
      const vm = this.service.getValueViewModel(item);

      // Single Source of Truth collapsed summary: explicitly distinguishes model rating vs manual tag
      const valParts: string[] = [];
      if (vm.snapshot?.result.state === "rated") {
        valParts.push(`评估 ${vm.snapshot.result.tier}·${vm.snapshot.result.score}`);
      } else if (vm.snapshot?.result.state === "pending") {
        valParts.push("价值待核");
      }
      if (vm.manualTier) {
        valParts.push(`标${vm.manualTier}`);
      }
      const tierPrefix = valParts.length > 0 ? `[${valParts.join(" / ")}] · ` : "";
      const prefix = currentNodes.length === 0 ? "未归档" : `已添加 ${currentNodes.length}`;
      if (!rec) {
        setSectionSummary(`${tierPrefix}${prefix}`);
        return;
      }
      if (isLivePreview) {
        setSectionSummary(`${tierPrefix}${prefix} · BM25 已召回 ${rec.candidates.length} 候选（待 LLM 判定）`);
        return;
      }
      const addableCount = rec.selected.filter((s) => !currentKeySet.has(s.key)).length;
      const suffix = addableCount > 0 ? `LLM 推荐新增 ${addableCount}` : "已对齐 ✓";
      setSectionSummary(`${tierPrefix}${prefix} · ${suffix}`);
    } catch {
      // ignore
    }
  }

  private renderBody(
    body: HTMLElement,
    item: any,
    setSectionSummary?: (summary: string) => void,
  ): void {
    const doc = body.ownerDocument;
    if (!doc) return;

    while (body.firstChild) {
      body.removeChild(body.firstChild);
    }

    if (!item || !item.isRegularItem?.()) {
      body.appendChild(
        el(doc, "div", { style: "opacity:0.7;font-size:12px;" }, "请选择常规文献条目。"),
      );
      return;
    }

    const itemID = Number(item.id);
    const itemKey = String(item.key);
    const cfg = this.service.getConfig();
    const { currentNodes, currentKeySet } = this.getLiveCurrentCollections(item);
    const { rec, isLivePreview } = this.resolveRecommendation(item);
    const undoRec = this.service.getLatestUndoForItem(itemKey);
    const isLoading = this.loadingKeys.has(itemKey);
    const isValueLoading = this.valueLoadingKeys.has(itemKey);
    const idxStatus = this.service.getIndexStatus();

    this.updateCollapsedSummary(item, setSectionSummary);

    const root = el(doc, "div", {
      style:
        "display:flex;flex-direction:column;gap:9px;font-size:12px;line-height:1.45;color:var(--fill-primary, inherit);",
    });

    // --- 1. Top Action Bar ---
    const toolbar = el(doc, "div", {
      style: "display:flex;flex-wrap:wrap;gap:5px;align-items:center;",
    });

    const llmReady = this.isLLMConfigured();
    const isLLMJudged = Boolean(rec && !isLivePreview && rec.engine === "hybrid-llm");

    // Auto-trigger LLM precision judgment once when user selects an unfiled item and LLM is configured
    if (
      llmReady &&
      !isLLMJudged &&
      !isLoading &&
      currentNodes.length === 0 &&
      idxStatus.ready &&
      !this.autoTriggeredKeys.has(itemKey)
    ) {
      this.autoTriggeredKeys.add(itemKey);
      setTimeout(() => {
        if (!this.loadingKeys.has(itemKey)) {
          void this.triggerAnalysis(itemID, itemKey, false, body, item, setSectionSummary);
        }
      }, 60);
    }

    const btnHybrid = el(doc, "button", {
      type: "button",
      style:
        "display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border-radius:6px;border:1px solid var(--accent-blue, #4072e5);background:var(--accent-blue, #4072e5);color:#fff;cursor:pointer;font-size:11.5px;font-weight:600;white-space:nowrap;",
    });
    btnHybrid.appendChild(createSvgIcon(doc, "sparkles", 12));
    btnHybrid.appendChild(
      doc.createTextNode(
        isLoading
          ? "LLM 精准判定中..."
          : isLLMJudged
          ? "重新 LLM 判定"
          : "LLM 精准判断",
      ),
    );
    btnHybrid.disabled = isLoading;
    btnHybrid.addEventListener("click", () => {
      void this.triggerAnalysis(itemID, itemKey, false, body, item, setSectionSummary);
    });

    const btnBm25 = el(doc, "button", {
      type: "button",
      style:
        "display:inline-flex;align-items:center;gap:4px;padding:4px 7px;border-radius:6px;border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;cursor:pointer;font-size:11px;white-space:nowrap;",
    });
    btnBm25.appendChild(createSvgIcon(doc, "refresh", 11));
    btnBm25.appendChild(doc.createTextNode("刷新召回"));
    btnBm25.disabled = isLoading;
    btnBm25.addEventListener("click", () => {
      void this.triggerAnalysis(itemID, itemKey, true, body, item, setSectionSummary);
    });

    const btnQuickTriage = el(doc, "button", {
      type: "button",
      title: "粘贴任意一段描述，即时判断应归属目录与学习价值",
      style:
        "display:inline-flex;align-items:center;gap:4px;padding:4px 7px;border-radius:6px;border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;cursor:pointer;font-size:11px;white-space:nowrap;",
    });
    btnQuickTriage.appendChild(createSvgIcon(doc, "search", 11));
    btnQuickTriage.appendChild(doc.createTextNode("文本快查"));
    btnQuickTriage.addEventListener("click", () => {
      openQuickTriageDialog(this.service);
    });

    const btnPromptMgr = el(doc, "button", {
      type: "button",
      style:
        "display:inline-flex;align-items:center;gap:4px;padding:4px 7px;border-radius:6px;border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;cursor:pointer;font-size:11px;white-space:nowrap;",
    });
    btnPromptMgr.appendChild(createSvgIcon(doc, "sliders", 11));
    btnPromptMgr.appendChild(doc.createTextNode("Prompt 管理"));
    btnPromptMgr.addEventListener("click", () => {
      openPromptManagerDialog(this.service, { initialTab: "collections" });
    });

    toolbar.appendChild(btnHybrid);
    toolbar.appendChild(btnBm25);
    toolbar.appendChild(btnQuickTriage);
    toolbar.appendChild(btnPromptMgr);

    if (undoRec) {
      const btnUndo = el(
        doc,
        "button",
        {
          type: "button",
          style:
            "padding:4px 7px;border-radius:5px;border:1px solid #d97706;background:transparent;color:#d97706;cursor:pointer;font-size:11px;",
        },
        "撤销上次",
      );
      btnUndo.addEventListener("click", async () => {
        btnUndo.disabled = true;
        await this.service.undoByRecordId(undoRec.id);
      });
      toolbar.appendChild(btnUndo);
    }

    root.appendChild(toolbar);

    // --- Engine / Index status strip ---
    if (idxStatus.building) {
      root.appendChild(
        el(
          doc,
          "div",
          {
            style:
              "padding:5px 8px;border-radius:5px;background:var(--material-mix-quinary, rgba(128,128,128,0.1));font-size:11px;",
          },
          "正在后台构建本地 BM25 索引，完成后将自动实时预览...",
        ),
      );
    } else if (rec) {
      const badgeRow = el(doc, "div", {
        style: "display:flex;flex-wrap:wrap;align-items:center;gap:6px;",
      });
      const badge = this.getEngineBadge(rec, isLivePreview);
      badgeRow.appendChild(
        el(
          doc,
          "span",
          {
            style: `padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:600;${badge.style}`,
          },
          badge.label,
        ),
      );
      badgeRow.appendChild(
        el(
          doc,
          "span",
          { style: "opacity:0.72;font-size:11px;" },
          isLivePreview
            ? `BM25 召回 ${rec.candidates.length} 候选 · 等待 LLM 精准判定`
            : `LLM 置信度 ${(rec.confidence * 100).toFixed(0)}% · 已添加 ${currentNodes.length} 个目录`,
        ),
      );
      root.appendChild(badgeRow);
    }

    // --- Duplicate warning ---
    if (rec?.possibleDuplicate) {
      const dupBox = el(doc, "div", {
        style: `padding:6px 8px;border-radius:6px;border:1px solid color-mix(in srgb, var(--accent-yellow, #faa700) 45%, transparent);background:${semanticTintBg(
          "--accent-yellow",
          "#faa700",
          11,
        )};font-size:11px;`,
      });
      dupBox.appendChild(
        el(
          doc,
          "span",
          { style: `font-weight:700;color:${semanticFg("--accent-yellow", "#faa700")};` },
          `疑似重复 (${rec.possibleDuplicate.reason}): `,
        ),
      );
      const dupLink = el(
        doc,
        "a",
        { href: "#", style: "text-decoration:underline;cursor:pointer;color:inherit;" },
        `${rec.possibleDuplicate.title.slice(0, 60)} [${rec.possibleDuplicate.itemKey}]`,
      );
      dupLink.addEventListener("click", (ev) => {
        ev.preventDefault();
        this.jumpToItemKey(rec.possibleDuplicate!.itemKey);
      });
      dupBox.appendChild(dupLink);
      root.appendChild(dupBox);
    }

    // --- Learning Value System v2 Card (Single Source of Truth ViewModel) ---
    const vm = this.service.getValueViewModel(item);
    root.appendChild(
      renderLearningValueCard({
        doc,
        vm,
        valueTagPrefix: cfg.valueTagPrefix,
        isLoading: isValueLoading,
        loadingStageText: this.valueStageByKey.get(itemKey),
        compact: true,
        onEvaluate: () => {
          void this.triggerStandaloneValueAudit(itemID, itemKey, body, item, setSectionSummary);
        },
        onOpenRubric: () => {
          openPromptManagerDialog(this.service, { initialTab: "value" });
        },
        onSelectManualTier: (nextTier) => {
          void this.service.applyItemValueTag(itemID, itemKey, nextTier);
        },
        onJumpToItem: (targetKey) => {
          this.jumpToItemKey(targetKey);
        },
      }),
    );

    // Build lookup maps for recommended items
    const recSelectedMap = new Map<string, SelectedCollection>();
    const candByKey = new Map<string, CandidateScore>();
    if (rec) {
      for (const s of rec.selected) recSelectedMap.set(s.key, s);
      for (const c of rec.candidates) candByKey.set(c.collectionKey, c);
    }

    // =========================================================================
    // SECTION A: 当前已添加的 Collections (Already Added)
    // =========================================================================
    const addedSec = el(doc, "div", {
      style: "display:flex;flex-direction:column;gap:4px;",
    });
    addedSec.appendChild(
      el(
        doc,
        "div",
        {
          style:
            "font-weight:700;font-size:11.5px;display:flex;justify-content:space-between;align-items:center;",
        },
        `当前已添加 (${currentNodes.length})`,
      ),
    );

    if (currentNodes.length === 0) {
      addedSec.appendChild(
        el(
          doc,
          "div",
          {
            style:
              "padding:6px 8px;border-radius:6px;border:1px dashed var(--color-border, rgba(128,128,128,0.3));opacity:0.75;font-size:11px;",
          },
          "当前未归入任何 Collection（Unfiled）— 可直接从下方推荐一键加入。",
        ),
      );
    } else {
      for (const node of currentNodes) {
        const isMatched = recSelectedMap.has(node.key);
        const matchedRole = recSelectedMap.get(node.key)?.role;
        const isNonLeafViolation = cfg.leafOnly && !node.isLeaf;

        const row = el(doc, "div", {
          style: `display:flex;align-items:center;gap:6px;padding:5px 7px;border-radius:6px;border:1px solid ${
            isNonLeafViolation
              ? "#f59e0b"
              : isMatched
              ? "#16a34a66"
              : "var(--color-border, rgba(128,128,128,0.28))"
          };background:${
            isNonLeafViolation
              ? "rgba(245,158,11,0.08)"
              : isMatched
              ? "rgba(22,163,74,0.07)"
              : "var(--material-mix-quinary, rgba(128,128,128,0.04))"
          };`,
        });

        const info = el(doc, "div", { style: "flex:1;min-width:0;" });
        const line1 = el(doc, "div", {
          style: "display:flex;align-items:center;gap:4px;flex-wrap:wrap;",
        });

        if (isNonLeafViolation) {
          line1.appendChild(
            el(
              doc,
              "span",
              {
                style:
                  "padding:1px 5px;border-radius:4px;font-size:10px;font-weight:700;background:#f59e0b;color:#fff;",
              },
              "⚠ 非叶滞留",
            ),
          );
        } else if (isMatched) {
          line1.appendChild(
            el(
              doc,
              "span",
              {
                style:
                  "padding:1px 5px;border-radius:4px;font-size:10px;font-weight:700;background:#16a34a;color:#fff;",
              },
              matchedRole === "primary" ? "✓ 已添加·推荐主类" : "✓ 已添加·推荐副类",
            ),
          );
        } else {
          line1.appendChild(
            el(
              doc,
              "span",
              {
                style:
                  "padding:1px 5px;border-radius:4px;font-size:10px;font-weight:600;background:#64748b;color:#fff;",
              },
              "✓ 已添加",
            ),
          );
        }

        line1.appendChild(
          el(doc, "strong", { style: "word-break:break-word;font-size:11.5px;" }, node.name),
        );
        info.appendChild(line1);
        info.appendChild(
          el(
            doc,
            "div",
            { style: "opacity:0.62;font-size:10px;word-break:break-all;" },
            node.path,
          ),
        );

        const btnRemove = el(
          doc,
          "button",
          {
            type: "button",
            title: `从「${node.name}」移出此文献`,
            style: `padding:2px 6px;border-radius:4px;border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:${semanticFg(
              "--accent-red",
              "#db2c3a",
            )};cursor:pointer;font-size:11px;flex-shrink:0;`,
          },
          "× 移出",
        );
        btnRemove.addEventListener("click", async () => {
          btnRemove.disabled = true;
          await this.service.removeSingleCollection(itemID, itemKey, node.key);
        });

        row.appendChild(info);
        row.appendChild(btnRemove);
        addedSec.appendChild(row);
      }
    }
    root.appendChild(addedSec);

    if (!rec) {
      root.appendChild(
        el(
          doc,
          "div",
          {
            style:
              "padding:7px 8px;border-radius:6px;border:1px dashed var(--color-border, rgba(128,128,128,0.3));opacity:0.8;font-size:11px;",
          },
          "BM25 索引就绪后将自动在此预览推荐可新增的 Collection，也可点击上方「LLM 深度推荐」。",
        ),
      );
      body.appendChild(root);
      return;
    }

    // =========================================================================
    // SECTION B: LLM 精准判定可新增 vs BM25 召回候选池
    // =========================================================================
    // When LLM hasn't judged yet, do NOT masquerade raw BM25 top-1 as a final Primary judgment;
    // clearly present the BM25 Recall Pool + prompt for LLM precision judgment!
    const addableSelected = isLivePreview
      ? []
      : rec.selected.filter((s) => !currentKeySet.has(s.key));
    const checkedToAdd = new Set<string>(addableSelected.map((s) => s.key));

    const recSec = el(doc, "div", {
      style: "display:flex;flex-direction:column;gap:5px;",
    });
    recSec.appendChild(
      el(
        doc,
        "div",
        { style: "font-weight:700;font-size:11.5px;" },
        isLivePreview
          ? `BM25 召回候选池 (Top ${Math.min(6, rec.candidates.length)}) · 待 LLM 精准判断`
          : `LLM 精准判定 · 可新增 (${addableSelected.length})`,
      ),
    );

    const diffHintEl = el(doc, "div", {
      style: "opacity:0.75;font-size:11px;",
    });
    const updateDiffHint = (): void => {
      const addN = checkedToAdd.size;
      const nonLeafN = cfg.leafOnly
        ? currentNodes.filter((n) => !n.isLeaf).length
        : 0;
      if (addN === 0) {
        diffHintEl.textContent = "勾选下方推荐目录，或直接点单条右侧的「+ 加入」。";
      } else {
        diffHintEl.textContent = `预览变更：将新增 ${addN} 个目录${
          nonLeafN > 0 && cfg.removeNonLeafOnAutoFile
            ? `，并清理 ${nonLeafN} 个非叶滞留容器`
            : ""
        }。`;
      }
    };

    const renderAddableCard = (opt: {
      key: string;
      name: string;
      path: string;
      roleLabel: string;
      roleBg: string;
      reason: string;
      bm25Rank: number | null;
      defaultChecked: boolean;
      exemplars: Array<{ itemKey: string; title: string; year: string }>;
    }): HTMLElement => {
      const card = el(doc, "div", {
        style:
          "padding:6px 8px;border-radius:6px;border:1px solid var(--color-border, rgba(128,128,128,0.3));background:var(--material-mix-quinary, rgba(37,99,235,0.05));",
      });

      const topRow = el(doc, "div", {
        style: "display:flex;align-items:flex-start;gap:6px;",
      });

      const cb = el(doc, "input", {
        type: "checkbox",
        style: "margin-top:2px;cursor:pointer;",
      });
      cb.checked = opt.defaultChecked;
      cb.addEventListener("change", () => {
        if (cb.checked) checkedToAdd.add(opt.key);
        else checkedToAdd.delete(opt.key);
        updateDiffHint();
      });

      const info = el(doc, "div", { style: "flex:1;min-width:0;" });
      const titleLine = el(doc, "div", {
        style: "display:flex;align-items:center;gap:4px;flex-wrap:wrap;",
      });
      titleLine.appendChild(
        el(
          doc,
          "span",
          {
            style: `padding:1px 5px;border-radius:4px;font-size:10px;font-weight:700;background:${opt.roleBg};color:#fff;`,
          },
          opt.roleLabel,
        ),
      );
      titleLine.appendChild(
        el(doc, "strong", { style: "word-break:break-word;font-size:11.5px;" }, opt.name),
      );
      if (opt.bm25Rank !== null) {
        titleLine.appendChild(
          el(doc, "span", { style: "opacity:0.65;font-size:10px;" }, `BM25 #${opt.bm25Rank}`),
        );
      }

      info.appendChild(titleLine);
      info.appendChild(
        el(doc, "div", { style: "opacity:0.62;font-size:10px;word-break:break-all;" }, opt.path),
      );
      if (opt.reason) {
        info.appendChild(
          el(doc, "div", { style: "margin-top:2px;font-size:11px;" }, opt.reason),
        );
      }

      if (opt.exemplars.length > 0) {
        const det = el(doc, "details", { style: "margin-top:3px;font-size:10.5px;" });
        det.appendChild(
          el(
            doc,
            "summary",
            { style: "cursor:pointer;opacity:0.75;" },
            `相似库内文献 (${opt.exemplars.length})`,
          ),
        );
        const list = el(doc, "div", {
          style: "display:flex;flex-direction:column;gap:2px;margin-top:2px;padding-left:6px;",
        });
        for (const ex of opt.exemplars) {
          const link = el(
            doc,
            "a",
            {
              href: "#",
              style: "color:inherit;text-decoration:underline;opacity:0.85;cursor:pointer;",
            },
            `• ${ex.title.slice(0, 68)}${ex.year ? ` (${ex.year})` : ""}`,
          );
          link.addEventListener("click", (ev) => {
            ev.preventDefault();
            this.jumpToItemKey(ex.itemKey);
          });
          list.appendChild(link);
        }
        det.appendChild(list);
        info.appendChild(det);
      }

      const btnQuickAdd = el(
        doc,
        "button",
        {
          type: "button",
          title: `立即加入到「${opt.name}」`,
          style:
            "padding:2px 7px;border-radius:4px;border:1px solid #16a34a;background:#16a34a;color:#fff;cursor:pointer;font-size:11px;font-weight:600;flex-shrink:0;",
        },
        "+ 加入",
      );
      btnQuickAdd.addEventListener("click", async () => {
        btnQuickAdd.disabled = true;
        await this.service.addSingleCollection(itemID, itemKey, opt.key);
      });

      topRow.appendChild(cb);
      topRow.appendChild(info);
      topRow.appendChild(btnQuickAdd);
      card.appendChild(topRow);
      return card;
    };

    if (isLivePreview) {
      recSec.appendChild(
        el(
          doc,
          "div",
          {
            style:
              "padding:6px 8px;border-radius:6px;background:rgba(37,99,235,0.06);border:1px solid rgba(37,99,235,0.22);font-size:11px;",
          },
          llmReady
            ? "BM25 已完成本地高召回初筛。点击上方「✦ LLM 精准判断」，将结合每个候选目录的准入/排除规则给出最终主副归属与理由；也可直接在下方召回池手动加入。"
            : "当前尚未配置 LLM API Key（仅展示 BM25 召回候选）。前往 Zotero 设置 → Smart Collections 配置模型后即可启用 LLM 精准判断。",
        ),
      );
      const recallCards = rec.candidates
        .filter((c) => !currentKeySet.has(c.collectionKey) && c.rrfScore > 0)
        .slice(0, 6);
      for (const c of recallCards) {
        recSec.appendChild(
          renderAddableCard({
            key: c.collectionKey,
            name: c.collectionName,
            path: c.path,
            roleLabel: `召回 #${c.finalRank}`,
            roleBg: "#3B8FA8",
            reason:
              c.taxonomyDescription?.slice(0, 96) ||
              `BM25 画像 #${c.channelARank} · 近邻 #${c.channelBRank}`,
            bm25Rank: c.finalRank,
            defaultChecked: false,
            exemplars: c.exemplars,
          }),
        );
      }
    } else if (addableSelected.length === 0) {
      recSec.appendChild(
        el(
          doc,
          "div",
          {
            style: `padding:6px 8px;border-radius:6px;background:${semanticTintBg(
              "--accent-green",
              "#39bf68",
              10,
            )};border:1px solid color-mix(in srgb, var(--accent-green, #39bf68) 32%, transparent);font-size:11.5px;color:${semanticFg(
              "--accent-green",
              "#39bf68",
            )};`,
          },
          "✓ LLM 精准判定的核心目录已全部添加！可展开下方 BM25 召回池按需补充。",
        ),
      );
    } else {
      for (const s of addableSelected) {
        const cand = candByKey.get(s.key);
        recSec.appendChild(
          renderAddableCard({
            key: s.key,
            name: s.name,
            path: s.path,
            roleLabel: s.role === "primary" ? "+ LLM 主归属" : "+ LLM 副归属",
            roleBg: s.role === "primary" ? "#2563eb" : "#0891b2",
            reason: s.reason,
            bm25Rank: s.bm25Rank,
            defaultChecked: true,
            exemplars: cand?.exemplars ?? [],
          }),
        );
      }
    }

    // Extra BM25 candidates not yet added and not in primary/secondary (shown after LLM judged)
    const shownKeys = new Set<string>([
      ...currentKeySet,
      ...addableSelected.map((s) => s.key),
    ]);
    const extraCands = isLivePreview
      ? []
      : rec.candidates
          .filter((c) => !shownKeys.has(c.collectionKey) && c.rrfScore > 0)
          .slice(0, 6);

    if (extraCands.length > 0) {
      const moreDet = el(doc, "details", { style: "margin-top:2px;" });
      moreDet.appendChild(
        el(
          doc,
          "summary",
          { style: "cursor:pointer;opacity:0.78;font-size:11px;font-weight:600;" },
          `更多可新增 BM25 候选 (${extraCands.length})`,
        ),
      );
      const moreWrap = el(doc, "div", {
        style: "display:flex;flex-direction:column;gap:4px;margin-top:4px;",
      });
      for (const c of extraCands) {
        moreWrap.appendChild(
          renderAddableCard({
            key: c.collectionKey,
            name: c.collectionName,
            path: c.path,
            roleLabel: `候选 #${c.finalRank}`,
            roleBg: "#64748b",
            reason:
              c.taxonomyDescription?.slice(0, 90) ||
              `BM25 画像 #${c.channelARank} / 近邻 #${c.channelBRank}`,
            bm25Rank: c.finalRank,
            defaultChecked: false,
            exemplars: c.exemplars,
          }),
        );
      }
      moreDet.appendChild(moreWrap);
      recSec.appendChild(moreDet);
    }

    root.appendChild(recSec);

    // --- Batch Apply Footer ---
    updateDiffHint();
    root.appendChild(diffHintEl);

    const applyBar = el(doc, "div", {
      style:
        "display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding-top:4px;border-top:1px solid var(--color-border, rgba(128,128,128,0.25));",
    });

    const btnAppendSelected = el(
      doc,
      "button",
      {
        type: "button",
        style:
          "padding:4px 10px;border-radius:5px;border:none;background:#16a34a;color:#fff;font-weight:600;cursor:pointer;font-size:11.5px;",
      },
      "一键加入所选",
    );
    btnAppendSelected.addEventListener("click", async () => {
      const chosen = Array.from(checkedToAdd);
      if (chosen.length === 0) {
        this.service.showToast("Smart Collections", "请先勾选至少 1 个可新增的 Collection。");
        return;
      }
      btnAppendSelected.disabled = true;
      await this.service.applyUserSelection({
        itemID,
        itemKey,
        selectedKeys: chosen,
        mode: "append",
        source: "manual-apply",
      });
      btnAppendSelected.disabled = false;
    });

    const btnReplaceWithRec = el(
      doc,
      "button",
      {
        type: "button",
        title: "仅保留推荐命中的目录与当前勾选目录，移出其余旧归属",
        style:
          "padding:4px 8px;border-radius:5px;border:1px solid var(--color-border, rgba(128,128,128,0.35));background:transparent;color:inherit;cursor:pointer;font-size:11px;",
      },
      "同步替换为推荐归属",
    );
    btnReplaceWithRec.addEventListener("click", async () => {
      const targetKeys = Array.from(
        new Set([
          ...rec.selected.map((s) => s.key),
          ...Array.from(checkedToAdd),
        ]),
      );
      if (targetKeys.length === 0) return;
      btnReplaceWithRec.disabled = true;
      await this.service.applyUserSelection({
        itemID,
        itemKey,
        selectedKeys: targetKeys,
        mode: "replace",
        source: "manual-apply",
      });
      btnReplaceWithRec.disabled = false;
    });

    applyBar.appendChild(btnAppendSelected);
    if (currentNodes.length > 0 && rec.selected.length > 0) {
      applyBar.appendChild(btnReplaceWithRec);
    }
    root.appendChild(applyBar);

    if (!isLivePreview && rec.gateReasons.length > 0) {
      root.appendChild(
        el(
          doc,
          "div",
          { style: "opacity:0.68;font-size:10.5px;" },
          `门控说明：${rec.gateReasons.join("；")}`,
        ),
      );
    }

    body.appendChild(root);
  }

  private async triggerAnalysis(
    itemID: number,
    itemKey: string,
    forceBM25Only: boolean,
    body: HTMLElement,
    item: any,
    setSectionSummary?: (summary: string) => void,
  ): Promise<void> {
    this.loadingKeys.add(itemKey);
    this.renderBody(body, item, setSectionSummary);
    try {
      await this.service.recommendItem(itemID, {
        allowAutoFile: false,
        forceBM25Only,
        waitForFulltext: true,
      });
    } catch (err) {
      this.service.showToast(
        "Smart Collections · 分析失败",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.loadingKeys.delete(itemKey);
      this.renderBody(body, item, setSectionSummary);
    }
  }

  private async triggerStandaloneValueAudit(
    itemID: number,
    itemKey: string,
    body: HTMLElement,
    item: any,
    setSectionSummary?: (summary: string) => void,
  ): Promise<void> {
    this.valueLoadingKeys.add(itemKey);
    this.valueStageByKey.set(itemKey, "正在准备正文与章节结构...");
    this.renderBody(body, item, setSectionSummary);
    try {
      const res = await this.service.evaluateItemValue(itemID, {
        waitForFulltext: true,
        autoApplyTag: this.service.getConfig().autoApplyValueTag,
        useLongDocAgent: true,
        onProgress: (stageMsg) => {
          this.valueStageByKey.set(itemKey, stageMsg);
          this.renderBody(body, item, setSectionSummary);
        },
      });
      if (res) {
        const { snapshot, decision } = res;
        if (snapshot.result.state === "rated") {
          const meta = VALUE_TIER_V2_META[snapshot.result.tier];
          this.service.showToast(
            `学习价值 · ${meta.label} (${snapshot.result.score}/100)`,
            snapshot.audit?.lesson?.text || decision.headline,
          );
        } else {
          this.service.showToast(
            "学习价值 · 待核（证据不足）",
            decision.reasons[0] || decision.headline,
          );
        }
      }
    } catch (err) {
      this.service.showToast(
        "Smart Collections · 价值评估失败",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.valueLoadingKeys.delete(itemKey);
      this.valueStageByKey.delete(itemKey);
      this.renderBody(body, item, setSectionSummary);
    }
  }

  private getEngineBadge(
    rec: RecommendationResult,
    isLivePreview: boolean,
  ): { label: string; style: string } {
    if (isLivePreview) {
      return {
        label: "BM25 召回池 · 待 LLM 精准判断",
        style: semanticPillStyle("--accent-teal", "#59adc4"),
      };
    }
    if (rec.applied && rec.tier === "auto-filed") {
      return {
        label: "LLM 精准自动归档",
        style: semanticPillStyle("--accent-green", "#39bf68"),
      };
    }
    if (rec.engine === "hybrid-llm") {
      return {
        label: "BM25 召回 → LLM 精准判定",
        style: semanticPillStyle("--accent-blue", "#4072e5"),
      };
    }
    return {
      label: "离线 BM25 召回",
      style: semanticPillStyle("--fill-secondary", "#64748b"),
    };
  }

  private jumpToItemKey(itemKey: string): void {
    try {
      const libID = Zotero.Libraries.userLibraryID;
      const target = Zotero.Items.getByLibraryAndKey(libID, itemKey);
      if (target) {
        const zp = Zotero.getActiveZoteroPane();
        void zp?.selectItem(target.id);
      }
    } catch {
      // ignore
    }
  }
}
