import { formatValueTag } from "../core/prompt-manager.ts";
import {
  VALUE_TIER_V2_META,
  type ValueReadingDecision,
  type ValueRelationSummary,
  type ValueSnapshotV2,
} from "../core/value-v2.ts";
import type { RecommendationResult, ValueTier } from "../core/types.ts";
import type { SmartCollectionsService } from "../service.ts";
import { openPromptManagerDialog } from "./prompt-manager-dialog.ts";
import { syncDialogTheme } from "./theme.ts";
import { renderLearningValueCard } from "./value-card.ts";

let activeService: SmartCollectionsService | null = null;
let initialDraftText = "";

export function openQuickTriageDialog(
  service: SmartCollectionsService,
  options: { initialText?: string } = {},
): void {
  activeService = service;
  initialDraftText = options.initialText ?? "";
  const win = Zotero.getMainWindow();
  win.openDialog(
    "chrome://smart-collections/content/quick-triage.xhtml",
    "smart-collections-quick-triage",
    "chrome,centerscreen,resizable,width=1020,height=680",
  );
}

/**
 * Bound by content/quick-triage.xhtml on load.
 */
export function initQuickTriageWindow(win: Window): void {
  syncDialogTheme(win);
  const service = activeService;
  if (!service) return;

  const doc = win.document;
  const byId = <T extends HTMLElement>(id: string): T | null =>
    doc.getElementById(id) as T | null;

  const elTitle = byId<HTMLInputElement>("qt-title");
  const elUrl = byId<HTMLInputElement>("qt-url");
  const elContent = byId<HTMLTextAreaElement>("qt-content");
  const elCharCount = byId<HTMLElement>("qt-char-count");
  const elResults = byId<HTMLElement>("qt-results");
  const elStatus = byId<HTMLElement>("qt-status");
  const elSaveWithValTag = byId<HTMLInputElement>("qt-save-with-val-tag");

  const btnLlm = byId<HTMLButtonElement>("qt-btn-llm");
  const btnBm25 = byId<HTMLButtonElement>("qt-btn-bm25");
  const btnClear = byId<HTMLButtonElement>("qt-btn-clear");
  const btnLocatePrimary = byId<HTMLButtonElement>("qt-btn-locate-primary");
  const btnSaveItem = byId<HTMLButtonElement>("qt-btn-save-item");
  const btnOpenRubric = byId<HTMLButtonElement>("qt-btn-open-rubric");

  let latestRec: RecommendationResult | null = null;
  let latestValueSnapshot: ValueSnapshotV2 | null = null;
  let latestRelation: ValueRelationSummary | null = null;
  let latestDecision: ValueReadingDecision | null = null;
  let latestValueError: string | undefined;
  const checkedKeys = new Set<string>();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let requestSeq = 0;
  let llmRunning = false;

  const setStatus = (msg: string): void => {
    if (elStatus) elStatus.textContent = msg;
  };

  const getInput = () => ({
    title: elTitle?.value.trim() ?? "",
    url: elUrl?.value.trim() ?? "",
    content: elContent?.value.trim() ?? "",
  });

  const updateFooterButtons = (): void => {
    const hasContent = Boolean(getInput().content || getInput().title);
    const primaryKey = latestRec?.selected[0]?.key ?? latestRec?.candidates[0]?.collectionKey;
    if (btnLocatePrimary) btnLocatePrimary.disabled = !primaryKey;
    if (btnSaveItem) btnSaveItem.disabled = !hasContent || llmRunning;
  };

  const renderEmpty = (): void => {
    if (!elResults) return;
    elResults.textContent = "";
    const box = doc.createElement("div");
    box.className = "empty-state";
    box.textContent =
      "在左侧输入或粘贴一段内容描述。系统会即时运行本地双通道 BM25 路由与库内相似文献查重，点击「LLM 精准归属 & 价值研判」可同时获得目录裁决与 S/A/B/C 学习价值建议。";
    elResults.appendChild(box);
    updateFooterButtons();
  };

  const renderResult = (rec: RecommendationResult, elapsedMs?: number): void => {
    if (!elResults) return;
    elResults.textContent = "";

    const cfg = service.getConfig();
    const isLLM = rec.engine === "hybrid-llm";

    // Header summary strip
    const topStrip = doc.createElement("div");
    topStrip.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;";
    const leftMeta = doc.createElement("div");
    leftMeta.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";

    const engPill = doc.createElement("span");
    engPill.className = isLLM ? "pill primary-role" : "pill neutral";
    engPill.textContent = isLLM
      ? `BM25 + LLM 精准研判 · 置信度 ${(rec.confidence * 100).toFixed(0)}%`
      : `BM25 瞬时召回（${rec.candidates.length} 候选）`;
    leftMeta.appendChild(engPill);

    if (elapsedMs !== undefined) {
      const timeSpan = doc.createElement("span");
      timeSpan.className = "hint";
      timeSpan.textContent = `${elapsedMs < 1000 ? `${elapsedMs}ms` : `${(elapsedMs / 1000).toFixed(1)}s`}`;
      leftMeta.appendChild(timeSpan);
    }
    topStrip.appendChild(leftMeta);
    elResults.appendChild(topStrip);

    // Error / downgrade hint if any
    if (rec.errorMessage) {
      const errBox = doc.createElement("div");
      errBox.className = "dup-banner";
      errBox.textContent = rec.errorMessage;
      elResults.appendChild(errBox);
    }

    // Duplicate warning
    if (rec.possibleDuplicate) {
      const dup = doc.createElement("div");
      dup.className = "dup-banner";
      const strong = doc.createElement("strong");
      strong.textContent = `疑似库内已收录（${rec.possibleDuplicate.reason}）：`;
      dup.appendChild(strong);
      const link = doc.createElement("a");
      link.href = "#";
      link.style.cssText = "color:inherit;text-decoration:underline;cursor:pointer;";
      link.textContent = `${rec.possibleDuplicate.title.slice(0, 75)} [${rec.possibleDuplicate.itemKey}]`;
      link.addEventListener("click", (ev) => {
        ev.preventDefault();
        service.navigateToItem(rec.possibleDuplicate!.itemKey);
      });
      dup.appendChild(link);
      elResults.appendChild(dup);
    }

    // 1) Learning Value System v2 Card (when LLM evaluated)
    if (latestValueSnapshot || latestValueError) {
      if (latestValueError) {
        const errBox = doc.createElement("div");
        errBox.className = "dup-banner";
        errBox.textContent = `学习价值审计提示：${latestValueError}`;
        elResults.appendChild(errBox);
      }
      if (latestValueSnapshot) {
        elResults.appendChild(
          renderLearningValueCard({
            doc,
            vm: {
              snapshot: latestValueSnapshot,
              relation: latestRelation ?? undefined,
              decision: latestDecision ?? undefined,
              hint: rec.valueHint,
              stale: false,
            },
            valueTagPrefix: cfg.valueTagPrefix,
            compact: false,
            onOpenRubric: () => {
              openPromptManagerDialog(service, { initialTab: "value" });
            },
            onJumpToItem: (targetKey) => {
              const ok = service.navigateToItem(targetKey);
              setStatus(ok ? `已跳转到库内文献 [${targetKey}]。` : `未在主库找到 [${targetKey}]。`);
            },
          }),
        );
      }
    } else if (!isLLM) {
      const hintCard = doc.createElement("div");
      hintCard.className = "card";
      hintCard.style.padding = "8px 11px";
      const hintTxt = doc.createElement("div");
      hintTxt.className = "hint";
      hintTxt.textContent =
        "当前为本地 BM25 瞬时路由。点击左侧「LLM 精准归属 & 价值研判」将并行运行目录归属与五维第一性原理学习价值深评（含原文引用核验与库内原论文关系检测）。";
      hintCard.appendChild(hintTxt);
      elResults.appendChild(hintCard);
    }

    // 2) Recommended Collections
    const colHeader = doc.createElement("div");
    colHeader.className = "section-title";
    colHeader.textContent = isLLM
      ? `推荐归属 Collection（${rec.selected.length}）`
      : `BM25 候选 Collection（Top ${Math.min(5, rec.candidates.length)}）`;
    elResults.appendChild(colHeader);

    if (isLLM && rec.selected.length > 0) {
      for (const s of rec.selected) {
        const row = doc.createElement("div");
        row.className = "col-item";

        const cb = doc.createElement("input");
        cb.type = "checkbox";
        cb.checked = checkedKeys.has(s.key);
        cb.style.marginTop = "3px";
        cb.addEventListener("change", () => {
          if (cb.checked) checkedKeys.add(s.key);
          else checkedKeys.delete(s.key);
          updateFooterButtons();
        });

        const body = doc.createElement("div");
        body.className = "col-item-body";

        const top = doc.createElement("div");
        top.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
        const role = doc.createElement("span");
        role.className = s.role === "primary" ? "pill primary-role" : "pill secondary-role";
        role.textContent = s.role === "primary" ? "主归属" : "副归属";
        const name = doc.createElement("strong");
        name.textContent = s.name;
        const rank = doc.createElement("span");
        rank.className = "hint";
        rank.textContent = s.bm25Rank ? `BM25 #${s.bm25Rank}` : "全量兜底";
        top.appendChild(role);
        top.appendChild(name);
        top.appendChild(rank);
        body.appendChild(top);

        const pathEl = doc.createElement("div");
        pathEl.className = "hint";
        pathEl.style.fontSize = "11px";
        pathEl.textContent = s.path;
        body.appendChild(pathEl);

        if (s.reason) {
          const reason = doc.createElement("div");
          reason.style.cssText = "font-size:12px;line-height:1.45;";
          reason.textContent = s.reason;
          body.appendChild(reason);
        }

        const btnLoc = doc.createElement("button");
        btnLoc.type = "button";
        btnLoc.className = "mini";
        btnLoc.textContent = "定位目录";
        btnLoc.addEventListener("click", () => {
          const ok = service.navigateToCollection(s.key);
          setStatus(ok ? `已在主窗口定位到「${s.name}」。` : `未找到目录 ${s.name}。`);
        });

        row.appendChild(cb);
        row.appendChild(body);
        row.appendChild(btnLoc);
        elResults.appendChild(row);
      }
    } else if (rec.candidates.length > 0) {
      for (const c of rec.candidates.slice(0, 5)) {
        const row = doc.createElement("div");
        row.className = "col-item";

        const cb = doc.createElement("input");
        cb.type = "checkbox";
        cb.checked = checkedKeys.has(c.collectionKey);
        cb.style.marginTop = "3px";
        cb.addEventListener("change", () => {
          if (cb.checked) checkedKeys.add(c.collectionKey);
          else checkedKeys.delete(c.collectionKey);
          updateFooterButtons();
        });

        const body = doc.createElement("div");
        body.className = "col-item-body";

        const top = doc.createElement("div");
        top.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
        const rankPill = doc.createElement("span");
        rankPill.className = c.finalRank === 1 ? "pill primary-role" : "pill neutral";
        rankPill.textContent = `#${c.finalRank}`;
        const name = doc.createElement("strong");
        name.textContent = c.collectionName;
        const score = doc.createElement("span");
        score.className = "hint";
        score.textContent = `画像 #${c.channelARank} · 近邻 #${c.channelBRank} · ${c.itemCount} 篇`;
        top.appendChild(rankPill);
        top.appendChild(name);
        top.appendChild(score);
        body.appendChild(top);

        const pathEl = doc.createElement("div");
        pathEl.className = "hint";
        pathEl.style.fontSize = "11px";
        pathEl.textContent = c.path;
        body.appendChild(pathEl);

        if (c.taxonomyDescription) {
          const desc = doc.createElement("div");
          desc.className = "hint";
          desc.style.fontSize = "11.5px";
          desc.textContent = c.taxonomyDescription.slice(0, 120);
          body.appendChild(desc);
        }

        const btnLoc = doc.createElement("button");
        btnLoc.type = "button";
        btnLoc.className = "mini";
        btnLoc.textContent = "定位目录";
        btnLoc.addEventListener("click", () => {
          const ok = service.navigateToCollection(c.collectionKey);
          setStatus(ok ? `已在主窗口定位到「${c.collectionName}」。` : `未找到目录 ${c.collectionName}。`);
        });

        row.appendChild(cb);
        row.appendChild(body);
        row.appendChild(btnLoc);
        elResults.appendChild(row);
      }
    } else {
      const none = doc.createElement("div");
      none.className = "hint";
      none.textContent = "未命中明显的候选目录，可补充更多关键词或专业术语后再试。";
      elResults.appendChild(none);
    }

    // 3) Closest existing papers in the user's library (deduplicated across candidates)
    const simMap = new Map<
      string,
      { itemKey: string; title: string; year: string; score: number; colName: string }
    >();
    for (const c of rec.candidates) {
      for (const ex of c.exemplars) {
        if (!ex.itemKey) continue;
        const prev = simMap.get(ex.itemKey);
        if (!prev || ex.score > prev.score) {
          simMap.set(ex.itemKey, {
            itemKey: ex.itemKey,
            title: ex.title,
            year: ex.year,
            score: ex.score,
            colName: c.collectionName,
          });
        }
      }
    }
    const closest = Array.from(simMap.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);

    if (closest.length > 0) {
      const simHeader = doc.createElement("div");
      simHeader.className = "section-title";
      simHeader.style.marginTop = "4px";
      simHeader.textContent = `库内最相似的已有文献（${closest.length} · 点击跳转定位）`;
      elResults.appendChild(simHeader);

      const comparedSet = new Set(rec.valueAssessment?.comparedItemKeys ?? []);
      for (const item of closest) {
        const row = doc.createElement("a");
        row.href = "#";
        row.className = "sim-link";

        const left = doc.createElement("div");
        left.style.cssText = "flex:1;min-width:0;";
        const titleLine = doc.createElement("div");
        titleLine.style.fontWeight = "500";
        titleLine.textContent = `${item.title.slice(0, 88)}${item.year ? ` (${item.year})` : ""}`;
        const subLine = doc.createElement("div");
        subLine.className = "hint";
        subLine.style.fontSize = "11px";
        subLine.textContent = `位于「${item.colName}」 · BM25 相似度 ${item.score.toFixed(2)}${
          comparedSet.has(item.itemKey) ? " · LLM 增量对比参照" : ""
        }`;
        left.appendChild(titleLine);
        left.appendChild(subLine);

        const jumpHint = doc.createElement("span");
        jumpHint.className = "hint";
        jumpHint.style.whiteSpace = "nowrap";
        jumpHint.textContent = "跳转 →";

        row.appendChild(left);
        row.appendChild(jumpHint);
        row.addEventListener("click", (ev) => {
          ev.preventDefault();
          const ok = service.navigateToItem(item.itemKey);
          setStatus(ok ? `已跳转到库内文献《${item.title.slice(0, 42)}》。` : "未在主库找到该条目。");
        });
        elResults.appendChild(row);
      }
    }

    updateFooterButtons();
  };

  const runBM25 = async (): Promise<void> => {
    const input = getInput();
    if (!input.content && !input.title) {
      latestRec = null;
      checkedKeys.clear();
      renderEmpty();
      setStatus("就绪（输入或粘贴内容后自动 BM25 瞬时路由）。");
      return;
    }

    const mySeq = ++requestSeq;
    const t0 = Date.now();
    try {
      const rec = await service.queryFreeTextBM25({
        title: input.title,
        content: input.content || input.title,
        url: input.url,
      });
      if (mySeq !== requestSeq) return;
      latestRec = rec;
      latestValueSnapshot = null;
      latestRelation = null;
      latestDecision = null;
      latestValueError = undefined;
      checkedKeys.clear();
      if (rec.candidates[0]) checkedKeys.add(rec.candidates[0].collectionKey);
      const elapsed = Date.now() - t0;
      renderResult(rec, elapsed);
      setStatus(`BM25 瞬时路由完成（${elapsed}ms，召回 ${rec.candidates.length} 个候选目录）。`);
    } catch (err) {
      setStatus(`BM25 查询失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const runLLM = async (): Promise<void> => {
    const input = getInput();
    if (!input.content && !input.title) {
      setStatus("请先输入或粘贴一段内容描述。");
      return;
    }

    const mySeq = ++requestSeq;
    llmRunning = true;
    if (btnLlm) {
      btnLlm.disabled = true;
      btnLlm.textContent = "LLM 研判中...";
    }
    if (btnBm25) btnBm25.disabled = true;
    updateFooterButtons();
    setStatus("正在执行 BM25 召回 + LLM 目录归属与学习价值综合研判...");

    const t0 = Date.now();
    try {
      const res = await service.queryFreeTextLLM({
        title: input.title,
        content: input.content || input.title,
        url: input.url,
      });
      if (mySeq !== requestSeq) return;
      const rec = res.recommendation;
      latestRec = rec;
      latestValueSnapshot = res.valueSnapshot;
      latestRelation = res.relation;
      latestDecision = res.decision;
      latestValueError = res.valueError;
      checkedKeys.clear();
      for (const s of rec.selected) checkedKeys.add(s.key);
      if (checkedKeys.size === 0 && rec.candidates[0]) {
        checkedKeys.add(rec.candidates[0].collectionKey);
      }
      const elapsed = Date.now() - t0;
      renderResult(rec, elapsed);
      const valDesc =
        res.valueSnapshot?.result.state === "rated"
          ? ` · 学习价值：${VALUE_TIER_V2_META[res.valueSnapshot.result.tier].shortLabel} (${res.valueSnapshot.result.score}/100)`
          : res.valueSnapshot?.result.state === "pending"
          ? " · 学习价值：待核（需更完整正文）"
          : "";
      setStatus(
        rec.engine === "hybrid-llm"
          ? `✓ LLM 研判完成（${(elapsed / 1000).toFixed(1)}s）${valDesc}`
          : `已回退到本地 BM25 结果（${rec.errorMessage || "未配置 LLM"}）`,
      );
    } catch (err) {
      setStatus(`LLM 研判失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      llmRunning = false;
      if (btnLlm) {
        btnLlm.disabled = false;
        btnLlm.textContent = "LLM 精准归属 & 价值研判";
      }
      if (btnBm25) btnBm25.disabled = false;
      updateFooterButtons();
    }
  };

  const onInputChanged = (): void => {
    const len = (elContent?.value ?? "").trim().length;
    if (elCharCount) elCharCount.textContent = `${len} 字`;
    updateFooterButtons();
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!llmRunning) void runBM25();
    }, 280);
  };

  elContent?.addEventListener("input", onInputChanged);
  elTitle?.addEventListener("input", onInputChanged);
  elContent?.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      void runLLM();
    }
  });

  btnBm25?.addEventListener("click", () => {
    void runBM25();
  });

  btnLlm?.addEventListener("click", () => {
    void runLLM();
  });

  btnClear?.addEventListener("click", () => {
    if (elTitle) elTitle.value = "";
    if (elUrl) elUrl.value = "";
    if (elContent) elContent.value = "";
    if (elCharCount) elCharCount.textContent = "0 字";
    latestRec = null;
    latestValueSnapshot = null;
    latestRelation = null;
    latestDecision = null;
    latestValueError = undefined;
    checkedKeys.clear();
    renderEmpty();
    setStatus("已清空。");
    elContent?.focus();
  });

  btnOpenRubric?.addEventListener("click", () => {
    openPromptManagerDialog(service, { initialTab: "value" });
  });

  btnLocatePrimary?.addEventListener("click", () => {
    const targetKey = latestRec?.selected[0]?.key ?? latestRec?.candidates[0]?.collectionKey;
    if (!targetKey) return;
    const ok = service.navigateToCollection(targetKey);
    setStatus(ok ? "已在 Zotero 主窗口定位到主推荐目录。" : "无法定位目标目录。");
  });

  btnSaveItem?.addEventListener("click", async () => {
    const input = getInput();
    if (!input.content && !input.title) return;

    const selectedKeys = Array.from(checkedKeys);
    const valTier: ValueTier | null =
      elSaveWithValTag?.checked && latestValueSnapshot?.result.state === "rated"
        ? latestValueSnapshot.result.tier
        : null;

    if (btnSaveItem) {
      btnSaveItem.disabled = true;
      btnSaveItem.textContent = "保存中...";
    }
    try {
      const created = await service.createItemFromFreeText({
        title: input.title,
        content: input.content || input.title,
        url: input.url || undefined,
        collectionKeys: selectedKeys,
        valueTier: valTier,
        recommendation: latestRec,
      });
      if (latestValueSnapshot) {
        await service.saveValueSnapshotForCreatedItem(
          created.itemKey,
          created.title,
          latestValueSnapshot,
        );
      }
      service.navigateToItem(created.itemKey);
      setStatus(
        `✓ 已创建新条目《${created.title.slice(0, 42)}》并归入 ${selectedKeys.length} 个目录${
          valTier ? `，已打标签 ${formatValueTag(valTier, service.getConfig().valueTagPrefix)}` : ""
        }。`,
      );
      service.showToast(
        "Smart Collections · 快查入库成功",
        `已保存《${created.title.slice(0, 40)}》${valTier ? ` [${valTier}级]` : ""}`,
      );
    } catch (err) {
      setStatus(`保存条目失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (btnSaveItem) {
        btnSaveItem.disabled = false;
        btnSaveItem.textContent = "保存为新条目并归入勾选目录";
      }
      updateFooterButtons();
    }
  });

  if (initialDraftText.trim() && elContent) {
    elContent.value = initialDraftText.trim();
    initialDraftText = "";
    onInputChanged();
  } else {
    renderEmpty();
    elContent?.focus();
  }

  win.addEventListener("unload", () => {
    if (debounceTimer) clearTimeout(debounceTimer);
  });
}
