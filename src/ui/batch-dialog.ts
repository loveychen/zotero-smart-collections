import {
  formatSourceClassLabel,
  VALUE_COVERAGE_LABELS,
  VALUE_TIER_V2_META,
  type ValueSnapshotV2,
} from "../core/value-v2.ts";
import type { RecommendationResult } from "../core/types.ts";
import type { BatchRunControl, SmartCollectionsService } from "../service.ts";
import { syncDialogTheme } from "./theme.ts";

export interface BatchDialogParams {
  title: string;
  itemIDs: number[];
  defaultForceBM25: boolean;
  defaultMode?: "confirm" | "hybrid-auto" | "bm25-only" | "value-only";
}

interface PendingDialogState {
  service: SmartCollectionsService;
  params: BatchDialogParams;
}

type RowPhase =
  | "queued"
  | "analyzing"
  | "ready"
  | "writing"
  | "applied"
  | "skipped"
  | "failed";

interface RowState {
  itemID: number;
  itemKey: string;
  title: string;
  phase: RowPhase;
  detailNote: string;
  rec: RecommendationResult | null;
  valueSnap: ValueSnapshotV2 | null;
  checked: boolean;
  // Live DOM handles for flicker-free in-place updates
  tr?: HTMLTableRowElement;
  cb?: HTMLInputElement;
  tdTier?: HTMLTableCellElement;
  tdValue?: HTMLTableCellElement;
  tdCols?: HTMLTableCellElement;
  tdReason?: HTMLTableCellElement;
}

let pendingState: PendingDialogState | null = null;

export function openBatchDialog(
  service: SmartCollectionsService,
  params: BatchDialogParams,
): void {
  pendingState = { service, params };
  const win = Zotero.getMainWindow();
  win.openDialog(
    "chrome://smart-collections/content/batch-dialog.xhtml",
    "smart-collections-batch-dialog",
    "chrome,centerscreen,resizable,width=1020,height=690",
  );
}

function bindSegmented(
  groupEl: HTMLElement | null,
  initialValue: string,
  onChange: (val: string) => void,
): { getValue: () => string; setValue: (v: string) => void } {
  let current = initialValue;
  const btns = groupEl
    ? Array.from(groupEl.querySelectorAll<HTMLButtonElement>(".seg-btn"))
    : [];

  const applyActive = (val: string): void => {
    current = val;
    for (const b of btns) {
      const v = b.dataset.value ?? b.dataset.filter ?? "";
      const active = v === val;
      b.classList.toggle("active", active);
      b.setAttribute("aria-checked", active ? "true" : "false");
    }
  };

  for (const b of btns) {
    b.addEventListener("click", () => {
      const v = b.dataset.value ?? b.dataset.filter ?? "";
      if (!v || v === current) return;
      applyActive(v);
      onChange(v);
    });
  }

  applyActive(initialValue);
  return { getValue: () => current, setValue: applyActive };
}

/**
 * Called by content/batch-dialog.xhtml on load.
 */
export function initBatchDialogWindow(win: Window): void {
  syncDialogTheme(win);
  const state = pendingState;
  if (!state) return;

  const { service, params } = state;
  const doc = win.document;

  const titleEl = doc.getElementById("sc-batch-title");
  const modeGroup = doc.getElementById("sc-batch-mode-group");
  const concGroup = doc.getElementById("sc-batch-conc-group");
  const writeGroup = doc.getElementById("sc-batch-write-group");
  const filterGroup = doc.getElementById("sc-batch-filter-group");
  const btnStart = doc.getElementById("sc-batch-start") as HTMLButtonElement | null;
  const btnStop = doc.getElementById("sc-batch-stop") as HTMLButtonElement | null;
  const btnApplyAll = doc.getElementById("sc-batch-apply-all") as HTMLButtonElement | null;
  const selectAllCb = doc.getElementById("sc-batch-select-all") as HTMLInputElement | null;
  const applyValTagsCb = doc.getElementById("sc-batch-apply-val-tags") as HTMLInputElement | null;
  const statusEl = doc.getElementById("sc-batch-status");
  const selectedCountEl = doc.getElementById("sc-batch-selected-count");
  const progressFill = doc.getElementById("sc-batch-progress-fill") as HTMLElement | null;
  const tbody = doc.getElementById("sc-batch-tbody");

  if (titleEl) titleEl.textContent = params.title;
  if (applyValTagsCb) applyValTagsCb.checked = service.getConfig().autoApplyValueTag;

  let activeFilter = "all";
  let isBusy = false;
  const initialMode =
    params.defaultMode ?? (params.defaultForceBM25 ? "bm25-only" : "confirm");
  const modeCtl = bindSegmented(modeGroup, initialMode, (nextMode) => {
    if (nextMode === "value-only" && applyValTagsCb) {
      applyValTagsCb.checked = true;
      for (const row of rowOrder) updateRowCells(row);
      updateSelectedCount();
    }
  });
  if (initialMode === "value-only" && applyValTagsCb) {
    applyValTagsCb.checked = true;
  }
  const defaultConc = String(
    [2, 4, 6, 8].includes(service.getConfig().batchConcurrency)
      ? service.getConfig().batchConcurrency
      : 4,
  );
  const concCtl = bindSegmented(concGroup, defaultConc, () => {});
  const writeCtl = bindSegmented(writeGroup, "append", () => {});

  let control: BatchRunControl = { cancelled: false };
  const rowsById = new Map<number, RowState>();
  const rowsByKey = new Map<string, RowState>();
  const rowOrder: RowState[] = [];

  const updateStatus = (text: string): void => {
    if (statusEl) statusEl.textContent = text;
  };

  const isRowActionable = (row: RowState): boolean => {
    if (row.phase === "applied" || row.phase === "writing" || row.rec?.applied) {
      return false;
    }
    const ratedTier =
      row.valueSnap?.result.state === "rated" ? row.valueSnap.result.tier : null;
    if (modeCtl.getValue() === "value-only") {
      // Strictly never check/apply `pending` rows so existing user tags are protected
      return Boolean(ratedTier);
    }
    const hasCols = Boolean(row.rec && row.rec.selected.length > 0);
    const hasValTag = Boolean(applyValTagsCb?.checked && ratedTier);
    return hasCols || hasValTag;
  };

  const updateSelectedCount = (): void => {
    let checkedN = 0;
    let actionableN = 0;
    for (const row of rowOrder) {
      if (isRowActionable(row)) {
        actionableN++;
        if (row.checked) checkedN++;
      }
    }
    if (selectedCountEl) {
      selectedCountEl.textContent = `已勾选 ${checkedN} / ${actionableN} 项可应用`;
    }
    if (btnApplyAll && !isBusy) {
      btnApplyAll.disabled = checkedN === 0;
    }
    if (selectAllCb) {
      selectAllCb.checked = actionableN > 0 && checkedN === actionableN;
      selectAllCb.indeterminate = checkedN > 0 && checkedN < actionableN;
    }
  };

  const shouldRowBeVisible = (row: RowState): boolean => {
    if (activeFilter === "all") return true;
    if (activeFilter === "actionable") return isRowActionable(row);
    if (activeFilter === "applied") {
      return row.phase === "applied" || Boolean(row.rec?.applied);
    }
    if (activeFilter === "val-pending") {
      return row.valueSnap?.result.state === "pending";
    }
    if (activeFilter.startsWith("val-")) {
      const want = activeFilter.slice(4);
      return (
        row.valueSnap?.result.state === "rated" && row.valueSnap.result.tier === want
      );
    }
    return true;
  };

  const updateRowCells = (row: RowState): void => {
    if (!row.tr || !row.cb || !row.tdTier || !row.tdValue || !row.tdCols || !row.tdReason) return;

    row.tr.style.display = shouldRowBeVisible(row) ? "" : "none";
    row.tr.className =
      row.phase === "analyzing" || row.phase === "writing"
        ? "row-active"
        : row.phase === "applied"
        ? "row-done"
        : row.phase === "failed"
        ? "row-error"
        : "";

    row.cb.checked = row.checked;
    row.cb.disabled = !isRowActionable(row);

    // 1) Status / Phase cell
    row.tdTier.textContent = "";
    const pill = doc.createElement("span");
    switch (row.phase) {
      case "queued":
        pill.className = "pill offline";
        pill.textContent = "排队等待";
        break;
      case "analyzing":
        pill.className = "pill running";
        pill.textContent = "LLM 分析中...";
        break;
      case "writing":
        pill.className = "pill running";
        pill.textContent = "写入中...";
        break;
      case "applied":
        pill.className = "pill ok";
        pill.textContent = "✓ 已写入";
        break;
      case "skipped":
        pill.className = "pill offline";
        pill.textContent = "无需变更";
        break;
      case "failed":
        pill.className = "pill err";
        pill.textContent = "✗ 失败";
        break;
      case "ready":
      default:
        if (row.rec?.applied) {
          pill.className = "pill ok";
          pill.textContent = "✓ 自动归档";
        } else if (row.rec?.tier === "bm25-offline") {
          pill.className = "pill offline";
          pill.textContent = `离线 ${(row.rec.confidence * 100).toFixed(0)}%`;
        } else if (row.rec) {
          pill.className = "pill review";
          pill.textContent = `待确认 ${(row.rec.confidence * 100).toFixed(0)}%`;
        }
        break;
    }
    row.tdTier.appendChild(pill);
    if (row.detailNote) {
      const sub = doc.createElement("div");
      sub.className = "row-subnote";
      sub.textContent = row.detailNote;
      row.tdTier.appendChild(sub);
    }

    // 2) Learning Value v2 cell
    row.tdValue.textContent = "";
    const snap = row.valueSnap;
    const hint = row.rec?.valueHint;
    if (snap) {
      if (snap.result.state === "rated") {
        const vPill = doc.createElement("span");
        vPill.className = `pill val-${snap.result.tier}`;
        vPill.textContent = `${VALUE_TIER_V2_META[snap.result.tier].shortLabel} · ${snap.result.score}`;
        row.tdValue.appendChild(vPill);
      } else {
        const pPill = doc.createElement("span");
        pPill.className = "pill review";
        pPill.textContent = `◌ 待核 · ${VALUE_COVERAGE_LABELS[snap.evidence.coverage]}`;
        row.tdValue.appendChild(pPill);
      }

      if (snap.audit?.source) {
        const srcNote = doc.createElement("div");
        srcNote.className = "row-subnote";
        srcNote.textContent = formatSourceClassLabel(snap.audit.source);
        row.tdValue.appendChild(srcNote);
      }
      if (snap.audit?.lesson?.text) {
        const vNote = doc.createElement("div");
        vNote.className = "row-subnote";
        vNote.textContent = snap.audit.lesson.text;
        row.tdValue.appendChild(vNote);
      }
    } else if (hint) {
      const hPill = doc.createElement("span");
      hPill.className = "pill offline";
      hPill.textContent = formatSourceClassLabel(hint.source);
      row.tdValue.appendChild(hPill);
      if (hint.lesson?.text) {
        const hNote = doc.createElement("div");
        hNote.className = "row-subnote";
        hNote.textContent = hint.lesson.text;
        row.tdValue.appendChild(hNote);
      }
    } else {
      const dash = doc.createElement("span");
      dash.className = "muted";
      dash.textContent = row.phase === "analyzing" ? "深度审计中..." : "—";
      row.tdValue.appendChild(dash);
    }

    // 3) Recommended collections cell
    row.tdCols.textContent = "";
    if (!row.rec) {
      const placeholder = doc.createElement("span");
      placeholder.className = "muted";
      placeholder.textContent =
        row.phase === "analyzing"
          ? "BM25 召回 → LLM 核验准入规则中..."
          : row.phase === "queued"
          ? "等待分析"
          : "—";
      row.tdCols.appendChild(placeholder);
    } else if (row.rec.selected.length === 0) {
      row.tdCols.textContent = "(无推荐)";
    } else {
      const existingSet = new Set([
        ...row.rec.existingLeafKeys,
        ...row.rec.existingNonLeafKeys,
      ]);
      const isNowApplied = row.phase === "applied" || row.rec.applied;

      const wrap = doc.createElement("div");
      wrap.className = "col-tags";
      for (const s of row.rec.selected) {
        const line = doc.createElement("div");
        line.className = "col-tag-row";

        const roleBadge = doc.createElement("span");
        roleBadge.className =
          s.role === "primary" ? "pill primary-role" : "pill secondary-role";
        roleBadge.textContent = s.role === "primary" ? "主" : "副";

        const nameSpan = doc.createElement("span");
        nameSpan.style.fontWeight = "600";
        nameSpan.textContent = s.name;

        const diffBadge = doc.createElement("span");
        if (isNowApplied) {
          diffBadge.className = "pill ok";
          diffBadge.textContent = "✓ 已加入";
        } else if (existingSet.has(s.key)) {
          diffBadge.className = "pill ok";
          diffBadge.textContent = "已有";
        } else {
          diffBadge.className = "pill offline";
          diffBadge.textContent = "+新增";
        }

        line.appendChild(roleBadge);
        line.appendChild(nameSpan);
        line.appendChild(diffBadge);
        wrap.appendChild(line);
      }
      row.tdCols.appendChild(wrap);
    }

    // 4) Reasoning cell
    if (modeCtl.getValue() === "value-only" && row.valueSnap) {
      const a = row.valueSnap.audit;
      const parts: string[] = [];
      if (a?.limitation?.text) parts.push(`边界：${a.limitation.text}`);
      if (a?.question) parts.push(`待核：${a.question}`);
      if (row.valueSnap.result.state === "pending") {
        parts.push(`覆盖度：${VALUE_COVERAGE_LABELS[row.valueSnap.evidence.coverage]}`);
      }
      row.tdReason.textContent = parts.join(" ｜ ") || a?.lesson?.text || "";
    } else if (row.rec) {
      const baseReason = row.rec.selected[0]?.reason || row.rec.gateReasons.join("；") || "";
      const q = row.rec.valueHint?.question;
      row.tdReason.textContent = q ? `${baseReason}${baseReason ? " ｜ 待核：" : "待核："}${q}` : baseReason;
    } else {
      row.tdReason.textContent = row.phase === "failed" ? row.detailNote : "";
    }
  };

  const createRowDom = (row: RowState): void => {
    if (!tbody) return;
    const tr = doc.createElement("tr");

    const tdCheck = doc.createElement("td");
    tdCheck.style.textAlign = "center";
    const cb = doc.createElement("input");
    cb.type = "checkbox";
    cb.addEventListener("change", () => {
      row.checked = cb.checked;
      updateSelectedCount();
    });
    tdCheck.appendChild(cb);

    const tdTitle = doc.createElement("td");
    tdTitle.style.fontWeight = "500";
    tdTitle.textContent = row.title;

    const tdTier = doc.createElement("td");
    const tdValue = doc.createElement("td");
    const tdCols = doc.createElement("td");
    const tdReason = doc.createElement("td");
    tdReason.className = "muted";

    tr.appendChild(tdCheck);
    tr.appendChild(tdTitle);
    tr.appendChild(tdTier);
    tr.appendChild(tdValue);
    tr.appendChild(tdCols);
    tr.appendChild(tdReason);
    tbody.appendChild(tr);

    row.tr = tr;
    row.cb = cb;
    row.tdTier = tdTier;
    row.tdValue = tdValue;
    row.tdCols = tdCols;
    row.tdReason = tdReason;
    updateRowCells(row);
  };

  const applyFilterVisibility = (): void => {
    for (const row of rowOrder) {
      if (row.tr) row.tr.style.display = shouldRowBeVisible(row) ? "" : "none";
    }
    updateSelectedCount();
  };

  bindSegmented(filterGroup, "all", (f) => {
    activeFilter = f;
    applyFilterVisibility();
  });

  applyValTagsCb?.addEventListener("change", () => {
    for (const row of rowOrder) {
      updateRowCells(row);
    }
    updateSelectedCount();
  });

  selectAllCb?.addEventListener("change", () => {
    const targetState = Boolean(selectAllCb.checked);
    for (const row of rowOrder) {
      if (shouldRowBeVisible(row) && isRowActionable(row)) {
        row.checked = targetState;
        if (row.cb) row.cb.checked = targetState;
      }
    }
    updateSelectedCount();
  });

  // Preload titles immediately so user sees all rows before clicking Start
  const preloadRows = async (): Promise<void> => {
    if (tbody) tbody.textContent = "";
    rowsById.clear();
    rowsByKey.clear();
    rowOrder.length = 0;

    try {
      const zoteroItems: any[] = await Zotero.Items.getAsync(params.itemIDs);
      for (const it of zoteroItems) {
        if (!it) continue;
        const id = Number(it.id);
        const key = String(it.key);
        const title = String(it.getField?.("title", false, true) ?? key);
        const row: RowState = {
          itemID: id,
          itemKey: key,
          title,
          phase: "queued",
          detailNote: "",
          rec: null,
          valueSnap: service.getValueSnapshotV2(key),
          checked: false,
        };
        rowsById.set(id, row);
        rowsByKey.set(key, row);
        rowOrder.push(row);
        createRowDom(row);
      }
    } catch {
      // Fallback: rows created on demand
    }

    const tokenEstimate = params.itemIDs.length * 2400;
    updateStatus(
      `已就绪 ${params.itemIDs.length} 篇${
        params.itemIDs.length > 20
          ? `（启用 LLM 时预估 ~${(tokenEstimate / 1000).toFixed(0)}k Input Tokens）`
          : ""
      }。选择模式与并发数后点击「开始分析」。`,
    );
    updateSelectedCount();
  };

  void preloadRows();

  btnStart?.addEventListener("click", async () => {
    control = { cancelled: false };
    isBusy = true;
    const analysisStart = Date.now();
    if (progressFill) {
      progressFill.style.backgroundColor = "var(--sc-accent)";
      progressFill.style.width = "0%";
    }

    for (const row of rowOrder) {
      row.phase = "queued";
      row.detailNote = "";
      row.rec = null;
      if (modeCtl.getValue() === "value-only") {
        row.valueSnap = null;
      }
      row.checked = false;
      updateRowCells(row);
    }

    const modeVal = modeCtl.getValue();
    const isValueOnly = modeVal === "value-only";
    const allowAutoFile = modeVal === "hybrid-auto";
    const forceBM25Only = modeVal === "bm25-only";
    const concurrency = Number(concCtl.getValue()) || 4;

    if (btnStart) btnStart.disabled = true;
    if (btnStop) btnStop.disabled = false;
    if (btnApplyAll) btnApplyAll.disabled = true;
    updateStatus(
      isValueOnly
        ? `正在以 ${concurrency} 路并发执行深度学习价值审计 ${params.itemIDs.length} 篇（不修改目录）...`
        : `正在以 ${concurrency} 路并发分析 ${params.itemIDs.length} 篇文献...`,
    );

    try {
      if (isValueOnly) {
        if (applyValTagsCb) applyValTagsCb.checked = true;
        await service.runBatchValueAssess(params.itemIDs, {
          concurrency,
          control,
          onItemStart: (itemID) => {
            const row = rowsById.get(itemID);
            if (row) {
              row.phase = "analyzing";
              row.detailNote = "";
              updateRowCells(row);
            }
          },
          onItemError: (itemID, message) => {
            const row = rowsById.get(itemID);
            if (row) {
              row.phase = "failed";
              row.detailNote = message.slice(0, 60);
              updateRowCells(row);
            }
          },
          onProgress: (p, latest, snap) => {
            if (latest || snap) {
              const key = snap?.ref.itemKey ?? latest?.itemKey ?? "";
              const row =
                (latest ? rowsById.get(latest.itemID) : undefined) ??
                (key ? rowsByKey.get(key) : undefined);
              if (row) {
                if (latest) row.rec = latest;
                if (snap) row.valueSnap = snap;
                row.phase = "ready";
                const rated = snap?.result.state === "rated" ? snap.result : null;
                row.detailNote = rated
                  ? `${rated.tier} · ${rated.score}分`
                  : "◌ 待核（不改标签）";
                row.checked = Boolean(rated);
                updateRowCells(row);
              }
            }
            if (progressFill && p.total > 0) {
              progressFill.style.width = `${Math.round((p.done / p.total) * 100)}%`;
            }
            const sec = ((Date.now() - analysisStart) / 1000).toFixed(1);
            const counts = { S: 0, A: 0, B: 0, C: 0, pending: 0 };
            for (const r of rowOrder) {
              const res = r.valueSnap?.result;
              if (res?.state === "rated") counts[res.tier]++;
              else if (res?.state === "pending") counts.pending++;
            }
            updateStatus(
              `价值审计进度 ${p.done}/${p.total}（${concurrency} 并发 · ${sec}s）· S:${counts.S} / A:${counts.A} / B:${counts.B} / C:${counts.C} / 待核:${counts.pending} · 失败 ${p.failed}`,
            );
            updateSelectedCount();
          },
        });
      } else {
        await service.runBatchRecommend(params.itemIDs, {
          allowAutoFile,
          forceBM25Only,
          concurrency,
          control,
          onItemStart: (itemID) => {
            const row = rowsById.get(itemID);
            if (row) {
              row.phase = "analyzing";
              row.detailNote = "";
              updateRowCells(row);
            }
          },
          onItemError: (itemID, message) => {
            const row = rowsById.get(itemID);
            if (row) {
              row.phase = "failed";
              row.detailNote = message.slice(0, 60);
              updateRowCells(row);
            }
          },
          onProgress: (p, latest) => {
            if (latest) {
              const row = rowsById.get(latest.itemID) ?? rowsByKey.get(latest.itemKey);
              if (row) {
                const existingSet = new Set([
                  ...latest.existingLeafKeys,
                  ...latest.existingNonLeafKeys,
                ]);
                const hasNew = latest.selected.some((s) => !existingSet.has(s.key));
                row.rec = latest;
                row.phase = latest.applied ? "applied" : "ready";
                row.detailNote = latest.applied ? "自动归档" : "";
                row.checked = !latest.applied && (hasNew || Boolean(applyValTagsCb?.checked && row.valueSnap?.result.state === "rated"));
                updateRowCells(row);
              }
            }
            if (progressFill && p.total > 0) {
              progressFill.style.width = `${Math.round((p.done / p.total) * 100)}%`;
            }
            const sec = ((Date.now() - analysisStart) / 1000).toFixed(1);
            updateStatus(
              `分析进度 ${p.done}/${p.total}（${concurrency} 并发 · ${sec}s）· 自动归档 ${p.autoFiled} · 待确认 ${p.needsReview} · 离线 ${p.offline} · 失败 ${p.failed}`,
            );
            updateSelectedCount();
          },
        });
      }
    } finally {
      isBusy = false;
      if (btnStart) btnStart.disabled = false;
      if (btnStop) btnStop.disabled = true;
      updateSelectedCount();
    }
  });

  btnStop?.addEventListener("click", () => {
    control.cancelled = true;
    updateStatus("已请求停止，等待当前并发中的请求完成...");
  });

  btnApplyAll?.addEventListener("click", async () => {
    const writeMode = writeCtl.getValue() === "replace" ? "replace" : "append";
    const toApply = rowOrder.filter((r) => r.checked && isRowActionable(r));
    if (toApply.length === 0) {
      updateStatus("没有待应用的已勾选条目。");
      return;
    }

    isBusy = true;
    if (btnStart) btnStart.disabled = true;
    if (btnApplyAll) {
      btnApplyAll.disabled = true;
      btnApplyAll.textContent = `写入中 0/${toApply.length}...`;
    }
    if (progressFill) {
      progressFill.style.backgroundColor = "var(--sc-green)";
      progressFill.style.width = "0%";
    }
    updateStatus(`正在分块事务写入 Zotero：0/${toApply.length}（每 8 条合并 1 次事务）...`);

    const isValueOnly = modeCtl.getValue() === "value-only";
    try {
      const summary = await service.applyBatchSelections(
        toApply.map((r) => ({
          itemID: r.itemID,
          itemKey: r.itemKey,
          itemTitle: r.title,
          selectedKeys: isValueOnly ? [] : (r.rec?.selected.map((s) => s.key) ?? []),
          // Strictly pass undefined when not rated so pending rows NEVER clear user tags!
          valueTier:
            r.valueSnap?.result.state === "rated" ? r.valueSnap.result.tier : undefined,
        })),
        {
          mode: writeMode,
          applyValueTags: isValueOnly || Boolean(applyValTagsCb?.checked),
          chunkSize: 8,
          onItemState: (itemKey, st, detail) => {
            const row = rowsByKey.get(itemKey);
            if (!row) return;
            row.phase = st;
            row.detailNote = detail ?? "";
            if (st === "applied" || st === "skipped") {
              row.checked = false;
              if (row.rec && st === "applied") row.rec.applied = true;
            }
            updateRowCells(row);
          },
          onProgress: (p) => {
            if (progressFill && p.total > 0) {
              progressFill.style.width = `${Math.round((p.done / p.total) * 100)}%`;
            }
            if (btnApplyAll) {
              btnApplyAll.textContent = `写入中 ${p.done}/${p.total}...`;
            }
            updateStatus(
              `分块事务写入进度：${p.done}/${p.total}（成功 ${p.applied} · 无需变更 ${p.skipped}${
                p.failed > 0 ? ` · 失败 ${p.failed}` : ""
              } · ${(p.elapsedMs / 1000).toFixed(2)}s）`,
            );
          },
        },
      );

      updateStatus(
        `✓ 批量写入完成：写入 ${summary.applied} 条、无需变更 ${summary.skipped} 条${
          summary.failed > 0 ? `、失败 ${summary.failed} 条` : ""
        }（总耗时 ${(summary.elapsedMs / 1000).toFixed(2)}s，已记录 Undo 日志并同步刷新 BM25 画像）。`,
      );
    } finally {
      isBusy = false;
      if (btnStart) btnStart.disabled = false;
      if (btnApplyAll) btnApplyAll.textContent = "一键应用勾选条目";
      if (progressFill) progressFill.style.backgroundColor = "var(--sc-accent)";
      updateSelectedCount();
    }
  });

  win.addEventListener("unload", () => {
    control.cancelled = true;
  });
}
