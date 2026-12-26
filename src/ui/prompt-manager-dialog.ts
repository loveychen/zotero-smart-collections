import {
  createDefaultValueRubric,
  createEmptyCollectionSpec,
  DEFAULT_FRAMEWORK_DESIGN_LOGIC,
  DEFAULT_SYSTEM_PROMPT_TEMPLATE,
  importMarkdownIntoProfile,
  isCollectionSpecDrifted,
  isCollectionSpecPopulated,
  normalizePromptProfile,
  normalizeValueRubric,
} from "../core/prompt-manager.ts";
import type {
  CollectionNode,
  CollectionSpec,
  DisambiguationRule,
  PromptProfile,
} from "../core/types.ts";
import type { SmartCollectionsService } from "../service.ts";
import { openQuickTriageDialog } from "./quick-triage-dialog.ts";
import { syncDialogTheme } from "./theme.ts";

export interface PromptManagerOpenOptions {
  initialTab?: "collections" | "framework" | "rules" | "value" | "preview";
  initialCollectionKey?: string;
}

let activeService: SmartCollectionsService | null = null;
let pendingOpenOptions: PromptManagerOpenOptions = {};

export function openPromptManagerDialog(
  service: SmartCollectionsService,
  options: PromptManagerOpenOptions = {},
): void {
  activeService = service;
  pendingOpenOptions = options;
  const win = Zotero.getMainWindow();
  win.openDialog(
    "chrome://smart-collections/content/prompt-manager.xhtml",
    "smart-collections-prompt-manager",
    "chrome,centerscreen,resizable,width=1080,height=740",
  );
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

export function initPromptManagerWindow(win: Window): void {
  syncDialogTheme(win);
  const service = activeService;
  if (!service) return;

  const opts = { ...pendingOpenOptions };
  const doc = win.document;
  const byId = <T extends HTMLElement>(id: string): T | null =>
    doc.getElementById(id) as T | null;

  let draft: PromptProfile = normalizePromptProfile(
    JSON.parse(JSON.stringify(service.getPromptProfile())),
  );
  const allCols: CollectionNode[] = service.getCollectionsSnapshot().collections;
  const config = service.getConfig();
  const targetCols = config.leafOnly ? allCols.filter((c) => c.isLeaf) : allCols;
  const targetKeySet = new Set(targetCols.map((c) => c.key));

  let selectedColKey: string | null =
    opts.initialCollectionKey && allCols.some((c) => c.key === opts.initialCollectionKey)
      ? opts.initialCollectionKey
      : targetCols[0]?.key ?? allCols[0]?.key ?? null;
  let selectedRuleIdx = draft.disambiguationRules.length > 0 ? 0 : -1;
  let batchCancelled = false;

  const elStatus = byId<HTMLElement>("pm-status");
  const elUpdated = byId<HTMLElement>("pm-updated-at");
  const elColBadge = byId<HTMLElement>("pm-tab-col-badge");
  const elRuleBadge = byId<HTMLElement>("pm-tab-rule-badge");
  const elGovStats = byId<HTMLElement>("pm-gov-stats");

  // Tab 1: Collections & Admission Criteria
  const elColSearch = byId<HTMLInputElement>("pm-col-search");
  const elColFilterGroup = byId<HTMLElement>("pm-col-filter-group");
  let activeColFilter = "targets";
  const elColList = byId<HTMLElement>("pm-col-list");
  const elColEmpty = byId<HTMLElement>("pm-col-empty-state");
  const elColEditor = byId<HTMLElement>("pm-col-editor");
  const elColTitle = byId<HTMLElement>("pm-col-title");
  const elColPath = byId<HTMLElement>("pm-col-path");
  const elColStatusPill = byId<HTMLElement>("pm-col-status-pill");
  const elColDriftPill = byId<HTMLElement>("pm-col-drift-pill");
  const elColSummary = byId<HTMLTextAreaElement>("pm-col-summary");
  const elColAdmissions = byId<HTMLTextAreaElement>("pm-col-admissions");
  const elColExclusions = byId<HTMLTextAreaElement>("pm-col-exclusions");
  const elColKeywords = byId<HTMLInputElement>("pm-col-keywords");
  const elColAnchors = byId<HTMLElement>("pm-col-anchors");

  const btnAiFillMissing = byId<HTMLButtonElement>("pm-btn-ai-fill-missing");
  const btnOfflineFillMissing = byId<HTMLButtonElement>("pm-btn-offline-fill-missing");
  const btnVerifyAll = byId<HTMLButtonElement>("pm-btn-verify-all");
  const btnAiStop = byId<HTMLButtonElement>("pm-btn-ai-stop");
  const btnAiDraftOne = byId<HTMLButtonElement>("pm-btn-ai-draft-one");
  const btnOfflineDraftOne = byId<HTMLButtonElement>("pm-btn-offline-draft-one");
  const btnVerifyOne = byId<HTMLButtonElement>("pm-btn-verify-one");
  const btnRefreshAnchors = byId<HTMLButtonElement>("pm-btn-refresh-anchors");

  // Tab 2: Framework & System Prompt
  const elInjectionGroup = byId<HTMLElement>("pm-injection-group");
  const elFramework = byId<HTMLTextAreaElement>("pm-framework-logic");
  const elTemplate = byId<HTMLTextAreaElement>("pm-system-template");

  // Tab 3: Disambiguation rules
  const elRuleList = byId<HTMLElement>("pm-rule-list");
  const elRuleEmpty = byId<HTMLElement>("pm-rule-empty-state");
  const elRuleEditor = byId<HTMLElement>("pm-rule-editor");
  const elRuleTitle = byId<HTMLInputElement>("pm-rule-title");
  const elRuleKeys = byId<HTMLInputElement>("pm-rule-keys");
  const elRuleAsk = byId<HTMLTextAreaElement>("pm-rule-ask");
  const elRuleCriteria = byId<HTMLTextAreaElement>("pm-rule-criteria");
  const btnDelRule = byId<HTMLButtonElement>("pm-btn-del-rule");

  // Tab 4: Learning Value Triage Rubric
  const elValEnabled = byId<HTMLInputElement>("pm-val-enabled");
  const elValHigh = byId<HTMLTextAreaElement>("pm-val-high-signals");
  const elValLow = byId<HTMLTextAreaElement>("pm-val-low-signals");
  const elValS = byId<HTMLTextAreaElement>("pm-val-tier-s");
  const elValA = byId<HTMLTextAreaElement>("pm-val-tier-a");
  const elValB = byId<HTMLTextAreaElement>("pm-val-tier-b");
  const elValC = byId<HTMLTextAreaElement>("pm-val-tier-c");

  // Tab 5: Preview
  const elPreviewMeta = byId<HTMLElement>("pm-preview-meta");
  const elPreviewSys = byId<HTMLElement>("pm-preview-system");
  const elPreviewUser = byId<HTMLElement>("pm-preview-user");

  const setStatus = (msg: string): void => {
    if (elStatus) elStatus.textContent = msg;
  };

  const getSpec = (key: string): CollectionSpec =>
    draft.collectionSpecs[key] ?? createEmptyCollectionSpec();

  const updateBadges = (): void => {
    let verified = 0;
    let aiDraft = 0;
    let empty = 0;
    let drifted = 0;

    for (const c of targetCols) {
      const spec = draft.collectionSpecs[c.key];
      if (!isCollectionSpecPopulated(spec)) empty++;
      else if (spec!.status === "verified") verified++;
      else aiDraft++;
      if (isCollectionSpecDrifted(spec, c.itemCount)) drifted++;
    }

    if (elColBadge) elColBadge.textContent = `${verified + aiDraft}/${targetCols.length}`;
    if (elRuleBadge) elRuleBadge.textContent = String(draft.disambiguationRules.length);
    if (elUpdated) {
      elUpdated.textContent = draft.updatedAt
        ? `上次保存：${draft.updatedAt.replace("T", " ").slice(0, 19)}`
        : "";
    }

    if (elGovStats) {
      elGovStats.textContent = "";
      const addPill = (cls: string, txt: string) => {
        const sp = doc.createElement("span");
        sp.className = `pill ${cls}`;
        sp.textContent = txt;
        elGovStats.appendChild(sp);
      };
      addPill("verified", `已确认 ${verified}`);
      addPill("draft", `AI 草稿 ${aiDraft}`);
      addPill("empty", `未维护 ${empty}`);
      if (drifted > 0) addPill("drifted", `待刷新 ${drifted}`);
    }
  };

  // --- Tabs switching ---
  const tabBtns = Array.from(doc.querySelectorAll<HTMLButtonElement>(".tab-btn"));
  const tabPanels = Array.from(doc.querySelectorAll<HTMLElement>(".tab-panel"));
  const switchTab = (tabName: string): void => {
    for (const b of tabBtns) {
      b.classList.toggle("active", b.dataset.tab === tabName);
    }
    for (const p of tabPanels) {
      p.classList.toggle("active", p.id === `tab-${tabName}`);
    }
    if (tabName === "preview") {
      void compilePreview();
    }
  };
  for (const b of tabBtns) {
    b.addEventListener("click", () => {
      if (b.dataset.tab) switchTab(b.dataset.tab);
    });
  }

  // --- Tab 1: Collection Spec Editor ---
  const renderColEditor = (): void => {
    const col = allCols.find((c) => c.key === selectedColKey);
    if (!col) {
      if (elColEmpty) elColEmpty.style.display = "block";
      if (elColEditor) elColEditor.style.display = "none";
      return;
    }
    if (elColEmpty) elColEmpty.style.display = "none";
    if (elColEditor) elColEditor.style.display = "flex";

    const spec = getSpec(col.key);
    const populated = isCollectionSpecPopulated(spec);
    const drifted = isCollectionSpecDrifted(spec, col.itemCount);

    if (elColTitle) elColTitle.textContent = `${col.name}  [${col.key}]`;
    if (elColPath) {
      elColPath.textContent = `${col.path} · ${col.isLeaf ? "叶节点" : "父容器"} · 当前 ${col.itemCount} 篇文献${
        spec.generatedAtItemCount !== undefined
          ? `（档案基线 ${spec.generatedAtItemCount} 篇）`
          : ""
      }`;
    }

    if (elColStatusPill) {
      if (!populated) {
        elColStatusPill.className = "pill empty";
        elColStatusPill.textContent = "未维护";
      } else if (spec.status === "verified") {
        elColStatusPill.className = "pill verified";
        elColStatusPill.textContent = "已确认 Verified";
      } else {
        elColStatusPill.className = "pill draft";
        elColStatusPill.textContent = "AI 草稿待审";
      }
    }
    if (elColDriftPill) {
      elColDriftPill.style.display = drifted ? "inline-block" : "none";
    }

    if (elColSummary) elColSummary.value = spec.summary;
    if (elColAdmissions) elColAdmissions.value = spec.admissionCriteria.join("\n");
    if (elColExclusions) elColExclusions.value = spec.exclusionCriteria.join("\n");
    if (elColKeywords) elColKeywords.value = spec.keywords.join(", ");

    if (elColAnchors) {
      elColAnchors.textContent = "";
      if (spec.anchorItems.length === 0) {
        const span = doc.createElement("span");
        span.className = "hint";
        span.textContent = "暂无标杆文献（点「AI 冷启动生成」「本地 BM25 预填」或「从目录重抽标杆」自动抽取）。";
        elColAnchors.appendChild(span);
      } else {
        for (const a of spec.anchorItems) {
          const line = doc.createElement("div");
          line.textContent = `• ${a.title}${a.year ? ` (${a.year})` : ""} [${a.itemKey}]`;
          elColAnchors.appendChild(line);
        }
      }
    }
  };

  const renderColList = (): void => {
    if (!elColList) return;
    elColList.textContent = "";
    const q = (elColSearch?.value ?? "").trim().toLowerCase();
    const filter = activeColFilter;

    const filtered = allCols.filter((c) => {
      const spec = draft.collectionSpecs[c.key];
      const populated = isCollectionSpecPopulated(spec);
      const drifted = isCollectionSpecDrifted(spec, c.itemCount);

      if (filter !== "all" && !targetKeySet.has(c.key)) return false;
      if (filter === "empty" && populated) return false;
      if (filter === "draft" && (!populated || spec!.status !== "ai-draft")) return false;
      if (filter === "verified" && (!populated || spec!.status !== "verified")) return false;
      if (filter === "drifted" && !drifted) return false;

      if (q) {
        return (
          c.name.toLowerCase().includes(q) ||
          c.key.toLowerCase().includes(q) ||
          c.path.toLowerCase().includes(q)
        );
      }
      return true;
    });

    for (const c of filtered) {
      const spec = draft.collectionSpecs[c.key];
      const populated = isCollectionSpecPopulated(spec);
      const drifted = isCollectionSpecDrifted(spec, c.itemCount);
      const dotStatus = !populated
        ? "empty"
        : spec!.status === "verified"
        ? "verified"
        : "draft";

      const row = doc.createElement("div");
      row.className = `list-item${c.key === selectedColKey ? " selected" : ""}`;

      const dot = doc.createElement("span");
      dot.className = `dot ${dotStatus}${drifted ? " drifted" : ""}`;

      const nameSpan = doc.createElement("span");
      nameSpan.style.flex = "1";
      nameSpan.style.overflow = "hidden";
      nameSpan.style.textOverflow = "ellipsis";
      nameSpan.style.whiteSpace = "nowrap";
      nameSpan.textContent = c.name;

      const cnt = doc.createElement("span");
      cnt.className = "hint";
      cnt.textContent = String(c.itemCount);

      row.appendChild(dot);
      row.appendChild(nameSpan);
      row.appendChild(cnt);
      row.addEventListener("click", () => {
        selectedColKey = c.key;
        renderColList();
        renderColEditor();
      });
      elColList.appendChild(row);
    }
    updateBadges();
  };

  const syncCurrentColFromInputs = (markVerified = false): void => {
    if (!selectedColKey) return;
    const col = allCols.find((c) => c.key === selectedColKey);
    const prev = getSpec(selectedColKey);
    const summary = elColSummary?.value.trim() ?? "";
    const admissionCriteria = linesToArray(elColAdmissions?.value ?? "");
    const exclusionCriteria = linesToArray(elColExclusions?.value ?? "");
    const keywords = csvToArray(elColKeywords?.value ?? "");

    const populated = Boolean(summary || admissionCriteria.length > 0 || keywords.length > 0);
    if (!populated && prev.anchorItems.length === 0) {
      delete draft.collectionSpecs[selectedColKey];
    } else {
      draft.collectionSpecs[selectedColKey] = {
        ...prev,
        summary,
        admissionCriteria,
        exclusionCriteria,
        keywords,
        status: markVerified
          ? "verified"
          : populated
          ? prev.status === "empty"
            ? "verified"
            : prev.status
          : "empty",
        generatedAtItemCount: markVerified
          ? col?.itemCount ?? prev.generatedAtItemCount
          : prev.generatedAtItemCount,
        updatedAt: new Date().toISOString(),
      };
    }
    updateBadges();
  };

  for (const input of [elColSummary, elColAdmissions, elColExclusions, elColKeywords]) {
    input?.addEventListener("input", () => {
      syncCurrentColFromInputs(false);
      renderColList();
    });
  }
  elColSearch?.addEventListener("input", renderColList);
  const filterBtns = elColFilterGroup
    ? Array.from(elColFilterGroup.querySelectorAll<HTMLButtonElement>(".chip-btn"))
    : [];
  for (const fb of filterBtns) {
    fb.addEventListener("click", () => {
      const f = fb.dataset.filter ?? "targets";
      activeColFilter = f;
      for (const b of filterBtns) {
        const isAct = (b.dataset.filter ?? "") === f;
        b.classList.toggle("active", isAct);
        b.setAttribute("aria-checked", isAct ? "true" : "false");
      }
      renderColList();
    });
  }

  btnVerifyOne?.addEventListener("click", () => {
    if (!selectedColKey) return;
    syncCurrentColFromInputs(true);
    renderColEditor();
    renderColList();
    setStatus(`已将 [${selectedColKey}] 标记为已确认（Verified），点击右上角保存生效。`);
  });

  btnVerifyAll?.addEventListener("click", () => {
    let count = 0;
    for (const c of targetCols) {
      const spec = draft.collectionSpecs[c.key];
      if (spec && isCollectionSpecPopulated(spec) && spec.status !== "verified") {
        spec.status = "verified";
        spec.generatedAtItemCount = c.itemCount;
        spec.updatedAt = new Date().toISOString();
        count++;
      }
    }
    renderColEditor();
    renderColList();
    setStatus(`已将 ${count} 个草稿目录批量标记为已确认（点击右上角保存生效）。`);
  });

  btnRefreshAnchors?.addEventListener("click", async () => {
    if (!selectedColKey) return;
    await service.ensureIndexReady();
    const anchors = service.engine.getCollectionRepresentativeAnchors(selectedColKey, 3);
    const prev = getSpec(selectedColKey);
    draft.collectionSpecs[selectedColKey] = {
      ...prev,
      anchorItems: anchors,
      updatedAt: new Date().toISOString(),
    };
    renderColEditor();
    setStatus(`已从本目录重新抽取 ${anchors.length} 篇中心标杆文献。`);
  });

  btnOfflineDraftOne?.addEventListener("click", async () => {
    if (!selectedColKey) return;
    btnOfflineDraftOne.disabled = true;
    setStatus(`正在使用本地 BM25/TF-IDF 预填 [${selectedColKey}] 档案...`);
    try {
      const spec = await service.coldStartCollectionOffline(selectedColKey);
      draft.collectionSpecs[selectedColKey] = spec;
      renderColEditor();
      renderColList();
      setStatus(`已完成 [${selectedColKey}] 本地离线冷启动草稿（零 API 消耗）。`);
    } catch (err) {
      setStatus(`离线冷启动失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      btnOfflineDraftOne.disabled = false;
    }
  });

  btnAiDraftOne?.addEventListener("click", async () => {
    if (!selectedColKey) return;
    btnAiDraftOne.disabled = true;
    setStatus(`正在提取 [${selectedColKey}] 本地特征词与代表文献，由 LLM 起草完整档案与准入规则...`);
    try {
      const spec = await service.coldStartCollectionAI(selectedColKey);
      draft.collectionSpecs[selectedColKey] = spec;
      renderColEditor();
      renderColList();
      setStatus(`AI 已生成 [${selectedColKey}] 定义、准入规则、排除规则与关键词（审核后可点「标记已确认」并保存）。`);
    } catch (err) {
      setStatus(`AI 冷启动失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      btnAiDraftOne.disabled = false;
    }
  });

  const runBatchColdStart = async (useLLM: boolean): Promise<void> => {
    const missing = targetCols.filter(
      (c) => !isCollectionSpecPopulated(draft.collectionSpecs[c.key]),
    );
    if (missing.length === 0) {
      setStatus("所有目标目录均已维护档案，无需冷启动补全！");
      return;
    }

    batchCancelled = false;
    if (btnAiFillMissing) btnAiFillMissing.disabled = true;
    if (btnOfflineFillMissing) btnOfflineFillMissing.disabled = true;
    if (btnAiStop) btnAiStop.disabled = false;

    let done = 0;
    let failed = 0;
    for (const col of missing) {
      if (batchCancelled) break;
      setStatus(
        `${useLLM ? "AI" : "本地 BM25"} 冷启动中 (${done + 1}/${missing.length})：${col.name}...`,
      );
      try {
        const spec = useLLM
          ? await service.coldStartCollectionAI(col.key)
          : await service.coldStartCollectionOffline(col.key);
        draft.collectionSpecs[col.key] = spec;
        done++;
        if (selectedColKey === col.key) renderColEditor();
        renderColList();
        // Periodically persist every 3 items so progress is never lost
        if (done % 3 === 0) {
          await service.savePromptProfile(draft);
        }
      } catch (err) {
        failed++;
        setStatus(`冷启动 ${col.name} 失败：${err instanceof Error ? err.message : String(err)}`);
        if (/API Key|401|403|未配置/i.test(String(err))) break;
      }
    }

    if (done > 0) {
      await service.savePromptProfile(draft);
    }

    if (btnAiFillMissing) btnAiFillMissing.disabled = false;
    if (btnOfflineFillMissing) btnOfflineFillMissing.disabled = false;
    if (btnAiStop) btnAiStop.disabled = true;
    setStatus(
      `批量冷启动完成：成功 ${done} 个，失败 ${failed} 个${batchCancelled ? "（已手动停止）" : ""}，已自动保存并同步 BM25。`,
    );
  };

  btnAiFillMissing?.addEventListener("click", () => void runBatchColdStart(true));
  btnOfflineFillMissing?.addEventListener("click", () => void runBatchColdStart(false));
  btnAiStop?.addEventListener("click", () => {
    batchCancelled = true;
    setStatus("已请求停止批量冷启动...");
  });

  // --- Tab 2: Framework Logic & System Prompt ---
  const injBtns = elInjectionGroup
    ? Array.from(elInjectionGroup.querySelectorAll<HTMLButtonElement>(".seg-btn"))
    : [];
  const syncInjectionButtons = (val: string): void => {
    for (const b of injBtns) {
      const isAct = (b.dataset.value ?? "") === val;
      b.classList.toggle("active", isAct);
      b.setAttribute("aria-checked", isAct ? "true" : "false");
    }
  };
  for (const b of injBtns) {
    b.addEventListener("click", () => {
      const v = b.dataset.value === "all-targets" ? "all-targets" : "candidates-only";
      draft.descriptionInjectionMode = v;
      syncInjectionButtons(v);
    });
  }

  const syncTab2FromDraft = (): void => {
    syncInjectionButtons(draft.descriptionInjectionMode);
    if (elFramework) elFramework.value = draft.frameworkDesignLogic;
    if (elTemplate) elTemplate.value = draft.systemPromptTemplate;
  };
  syncTab2FromDraft();
  elFramework?.addEventListener("input", () => {
    draft.frameworkDesignLogic = elFramework.value;
  });
  elTemplate?.addEventListener("input", () => {
    draft.systemPromptTemplate = elTemplate.value;
  });

  byId<HTMLButtonElement>("pm-btn-reset-framework")?.addEventListener("click", () => {
    draft.frameworkDesignLogic = DEFAULT_FRAMEWORK_DESIGN_LOGIC;
    if (elFramework) elFramework.value = draft.frameworkDesignLogic;
    setStatus("已恢复默认框架设计逻辑（记得点击右上角保存）。");
  });

  byId<HTMLButtonElement>("pm-btn-reset-template")?.addEventListener("click", () => {
    draft.systemPromptTemplate = DEFAULT_SYSTEM_PROMPT_TEMPLATE;
    if (elTemplate) elTemplate.value = draft.systemPromptTemplate;
    setStatus("已恢复默认 System Prompt 模板（记得点击右上角保存）。");
  });

  byId<HTMLButtonElement>("pm-btn-ai-framework")?.addEventListener("click", async () => {
    const btn = byId<HTMLButtonElement>("pm-btn-ai-framework");
    if (btn) btn.disabled = true;
    setStatus("正在调用 LLM 分析整棵目录树并提炼框架设计逻辑...");
    try {
      const drafted = await service.aiDraftFrameworkLogic();
      draft.frameworkDesignLogic = drafted;
      if (elFramework) elFramework.value = drafted;
      setStatus("AI 已生成框架设计逻辑草稿，可微调后点击保存。");
    } catch (err) {
      setStatus(`生成失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // --- Tab 3: Disambiguation rules ---
  const renderRuleEditor = (): void => {
    const rule = draft.disambiguationRules[selectedRuleIdx];
    if (!rule) {
      if (elRuleEmpty) elRuleEmpty.style.display = "block";
      if (elRuleEditor) elRuleEditor.style.display = "none";
      if (btnDelRule) btnDelRule.disabled = true;
      return;
    }
    if (elRuleEmpty) elRuleEmpty.style.display = "none";
    if (elRuleEditor) elRuleEditor.style.display = "flex";
    if (btnDelRule) btnDelRule.disabled = false;

    if (elRuleTitle) elRuleTitle.value = rule.title;
    if (elRuleKeys) elRuleKeys.value = rule.mentionedKeys.join(", ");
    if (elRuleAsk) elRuleAsk.value = rule.askFirst;
    if (elRuleCriteria) elRuleCriteria.value = rule.criteria;
  };

  const renderRuleList = (): void => {
    if (!elRuleList) return;
    elRuleList.textContent = "";
    draft.disambiguationRules.forEach((rule, idx) => {
      const row = doc.createElement("div");
      row.className = `list-item${idx === selectedRuleIdx ? " selected" : ""}`;
      const txt = doc.createElement("span");
      txt.style.flex = "1";
      txt.textContent = `${idx + 1}. ${rule.title || "(未命名规则)"}`;
      row.appendChild(txt);
      row.addEventListener("click", () => {
        selectedRuleIdx = idx;
        renderRuleList();
        renderRuleEditor();
      });
      elRuleList.appendChild(row);
    });
    updateBadges();
  };

  const syncRuleFromInputs = (): void => {
    const rule = draft.disambiguationRules[selectedRuleIdx];
    if (!rule) return;
    rule.title = elRuleTitle?.value ?? "";
    const keys = (elRuleKeys?.value ?? "")
      .split(/[,，\s]+/)
      .map((s) => s.trim().toUpperCase())
      .filter((s) => s.length >= 4);
    rule.mentionedKeys = Array.from(new Set(keys));
    rule.mentionedNames = rule.mentionedKeys
      .map((k) => allCols.find((c) => c.key === k)?.name.toLowerCase())
      .filter((n): n is string => Boolean(n));
    rule.askFirst = elRuleAsk?.value ?? "";
    rule.criteria = elRuleCriteria?.value ?? "";
    renderRuleList();
  };

  for (const input of [elRuleTitle, elRuleKeys, elRuleAsk, elRuleCriteria]) {
    input?.addEventListener("input", syncRuleFromInputs);
  }

  byId<HTMLButtonElement>("pm-btn-add-rule")?.addEventListener("click", () => {
    const newRule: DisambiguationRule = {
      id: `rule-${Date.now()}`,
      title: "新易混淆边界规则",
      askFirst: "",
      criteria: "",
      mentionedKeys: [],
      mentionedNames: [],
    };
    draft.disambiguationRules.push(newRule);
    selectedRuleIdx = draft.disambiguationRules.length - 1;
    renderRuleList();
    renderRuleEditor();
  });

  btnDelRule?.addEventListener("click", () => {
    if (selectedRuleIdx < 0 || selectedRuleIdx >= draft.disambiguationRules.length) return;
    draft.disambiguationRules.splice(selectedRuleIdx, 1);
    selectedRuleIdx = Math.min(selectedRuleIdx, draft.disambiguationRules.length - 1);
    renderRuleList();
    renderRuleEditor();
  });

  // --- Tab 4: Live Compiled Prompt Preview ---
  let lastCompiledFullText = "";
  const compilePreview = async (): Promise<void> => {
    await service.savePromptProfile(draft);
    let selectedItemID: number | undefined;
    try {
      const zp = Zotero.getActiveZoteroPane();
      const sel = zp?.getSelectedItems?.() ?? [];
      const reg = sel.find((it: any) => it && it.isRegularItem?.());
      if (reg) selectedItemID = Number(reg.id);
    } catch {
      // fallback to sample
    }

    const { itemTitle, prompt } = await service.previewPromptForItem(selectedItemID);
    if (elPreviewMeta) {
      elPreviewMeta.textContent = `预览条目：「${itemTitle.slice(0, 42)}」 · 预估 ~${prompt.estimatedTokens} Tokens · 边界规则 ${prompt.injectedRuleCount} 条 · 全目录兜底=${prompt.includedFullDirectory ? "是" : "否"}`;
    }
    if (elPreviewSys) elPreviewSys.textContent = prompt.system;
    if (elPreviewUser) elPreviewUser.textContent = prompt.user;
    lastCompiledFullText = `=== SYSTEM PROMPT ===\n${prompt.system}\n\n=== USER PROMPT ===\n${prompt.user}`;
  };

  byId<HTMLButtonElement>("pm-btn-compile-preview")?.addEventListener("click", () => {
    setStatus("正在编译最新 Prompt 预览...");
    void compilePreview()
      .then(() => setStatus("Prompt 预览已更新（并已保存当前修改）。"))
      .catch((e) => setStatus(`预览失败：${String(e)}`));
  });

  byId<HTMLButtonElement>("pm-btn-copy-preview")?.addEventListener("click", () => {
    if (!lastCompiledFullText) return;
    try {
      const clipboard = Components.classes["@mozilla.org/widget/clipboardhelper;1"].getService(
        Components.interfaces.nsIClipboardHelper,
      );
      clipboard.copyString(lastCompiledFullText);
      setStatus("已复制完整 System + User Prompt 到剪贴板。");
    } catch {
      setStatus("复制失败，请手动选中文本框内容复制。");
    }
  });

  // --- Tab 4: Learning Value Triage Rubric ---
  const syncValueTabFromDraft = (): void => {
    const r = normalizeValueRubric(draft.valueRubric);
    if (elValEnabled) elValEnabled.checked = r.enabled;
    if (elValHigh) elValHigh.value = r.highValueSignals.join("\n");
    if (elValLow) elValLow.value = r.lowValueSignals.join("\n");
    if (elValS) elValS.value = r.tierGuidelines.S;
    if (elValA) elValA.value = r.tierGuidelines.A;
    if (elValB) elValB.value = r.tierGuidelines.B;
    if (elValC) elValC.value = r.tierGuidelines.C;
  };
  syncValueTabFromDraft();

  const onValueRubricEdited = (): void => {
    const base = createDefaultValueRubric();
    draft.valueRubric = {
      enabled: Boolean(elValEnabled?.checked),
      highValueSignals: linesToArray(elValHigh?.value ?? ""),
      lowValueSignals: linesToArray(elValLow?.value ?? ""),
      tierGuidelines: {
        S: elValS?.value.trim() || base.tierGuidelines.S,
        A: elValA?.value.trim() || base.tierGuidelines.A,
        B: elValB?.value.trim() || base.tierGuidelines.B,
        C: elValC?.value.trim() || base.tierGuidelines.C,
      },
      updatedAt: new Date().toISOString(),
    };
  };

  elValEnabled?.addEventListener("change", onValueRubricEdited);
  elValHigh?.addEventListener("input", onValueRubricEdited);
  elValLow?.addEventListener("input", onValueRubricEdited);
  elValS?.addEventListener("input", onValueRubricEdited);
  elValA?.addEventListener("input", onValueRubricEdited);
  elValB?.addEventListener("input", onValueRubricEdited);
  elValC?.addEventListener("input", onValueRubricEdited);

  byId<HTMLButtonElement>("pm-btn-reset-value")?.addEventListener("click", () => {
    draft.valueRubric = {
      ...createDefaultValueRubric(),
      updatedAt: new Date().toISOString(),
    };
    syncValueTabFromDraft();
    setStatus("已恢复默认学习价值标尺（点击「保存并同步 BM25」生效并云同步）。");
  });

  // --- Topbar actions ---
  byId<HTMLButtonElement>("pm-btn-quick-triage")?.addEventListener("click", () => {
    openQuickTriageDialog(service);
  });

  byId<HTMLButtonElement>("pm-btn-import-md")?.addEventListener("click", () => {
    try {
      const fp = Components.classes["@mozilla.org/filepicker;1"].createInstance(
        Components.interfaces.nsIFilePicker,
      );
      fp.init(win, "选择分类规范 Markdown（如 collection-taxonomy.md）", Components.interfaces.nsIFilePicker.modeOpen);
      fp.appendFilter("Markdown", "*.md; *.markdown; *.txt");
      fp.appendFilters(Components.interfaces.nsIFilePicker.filterAll);
      fp.open(async (rv: number) => {
        if (rv !== Components.interfaces.nsIFilePicker.returnOK || !fp.file?.path) return;
        try {
          const md = await service.storage.readExternalTextFile(fp.file.path);
          if (!md) {
            setStatus("无法读取所选 Markdown 文件。");
            return;
          }
          const imported = importMarkdownIntoProfile({
            profile: draft,
            markdown: md,
            collections: allCols,
            sourcePath: fp.file.path,
            overwriteExisting: true,
          });
          draft = imported.profile;
          syncTab2FromDraft();
          renderColList();
          renderColEditor();
          selectedRuleIdx = draft.disambiguationRules.length > 0 ? 0 : -1;
          renderRuleList();
          renderRuleEditor();
          setStatus(
            `导入成功：${imported.importedDescriptions} 个目录定义、${imported.importedRules} 条边界规则${imported.importedFramework ? " + 框架设计逻辑" : ""}（点击「保存并同步 BM25」生效）。`,
          );
        } catch (err) {
          setStatus(`导入失败：${String(err)}`);
        }
      });
    } catch (err) {
      setStatus(`无法打开文件选择器：${String(err)}`);
    }
  });

  byId<HTMLButtonElement>("pm-btn-import-json")?.addEventListener("click", () => {
    try {
      const fp = Components.classes["@mozilla.org/filepicker;1"].createInstance(
        Components.interfaces.nsIFilePicker,
      );
      fp.init(win, "导入 Prompt Profile JSON", Components.interfaces.nsIFilePicker.modeOpen);
      fp.appendFilter("JSON", "*.json");
      fp.open(async (rv: number) => {
        if (rv !== Components.interfaces.nsIFilePicker.returnOK || !fp.file?.path) return;
        try {
          const raw = await service.storage.readExternalTextFile(fp.file.path);
          if (!raw) return;
          const parsed = normalizePromptProfile(JSON.parse(raw) as Partial<PromptProfile>);
          draft = parsed;
          syncTab2FromDraft();
          syncValueTabFromDraft();
          renderColList();
          renderColEditor();
          selectedRuleIdx = draft.disambiguationRules.length > 0 ? 0 : -1;
          renderRuleList();
          renderRuleEditor();
          setStatus("已导入 JSON 配置草稿，点击「保存并同步 BM25」生效。");
        } catch (err) {
          setStatus(`导入 JSON 失败：${String(err)}`);
        }
      });
    } catch (err) {
      setStatus(`无法打开文件选择器：${String(err)}`);
    }
  });

  byId<HTMLButtonElement>("pm-btn-export-json")?.addEventListener("click", () => {
    try {
      const fp = Components.classes["@mozilla.org/filepicker;1"].createInstance(
        Components.interfaces.nsIFilePicker,
      );
      fp.init(win, "导出 Prompt Profile JSON", Components.interfaces.nsIFilePicker.modeSave);
      fp.defaultString = "zotero-smart-collections-profile.json";
      fp.appendFilter("JSON", "*.json");
      fp.open(async (rv: number) => {
        if (
          (rv !== Components.interfaces.nsIFilePicker.returnOK &&
            rv !== Components.interfaces.nsIFilePicker.returnReplace) ||
          !fp.file?.path
        ) {
          return;
        }
        try {
          await service.storage.writeExternalTextFile(
            fp.file.path,
            JSON.stringify(draft, null, 2),
          );
          setStatus(`已导出 Collection 档案与 Prompt 配置到 ${fp.file.path}`);
        } catch (err) {
          setStatus(`导出失败：${String(err)}`);
        }
      });
    } catch (err) {
      setStatus(`无法打开保存对话框：${String(err)}`);
    }
  });

  byId<HTMLButtonElement>("pm-btn-save")?.addEventListener("click", async () => {
    const saved = await service.savePromptProfile(draft);
    draft = normalizePromptProfile(JSON.parse(JSON.stringify(saved)));
    updateBadges();
    setStatus("✓ 已保存全部 Collection 档案、准入规则与 Prompt 配置，并已同步刷新 BM25 画像。");
  });

  // Initial render & optional tab jump
  renderColList();
  renderColEditor();
  renderRuleList();
  renderRuleEditor();
  updateBadges();
  if (opts.initialTab) {
    switchTab(opts.initialTab);
  }

  win.addEventListener("unload", () => {
    batchCancelled = true;
  });
}
