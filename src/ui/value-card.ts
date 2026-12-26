import { formatValueTag } from "../core/prompt-manager.ts";
import {
  formatSourceClassLabel,
  VALUE_AXES,
  VALUE_AXIS_META,
  VALUE_COVERAGE_LABELS,
  VALUE_ISSUE_LABELS,
  VALUE_TIER_V2_META,
  type ValueAxis,
  type ValueRelationEdge,
  type ValueTierV2,
  type ValueViewModel,
} from "../core/value-v2.ts";
import { createSvgIcon } from "./icons.ts";

const XHTML_NS = "http://www.w3.org/1999/xhtml";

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
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function oklabTint(accentVar: string, fallbackHex: string, pct: number): string {
  return `color-mix(in oklab, var(${accentVar}, ${fallbackHex}) ${pct}%, transparent)`;
}

function oklabBorder(accentVar: string, fallbackHex: string, pct: number): string {
  return `color-mix(in oklab, var(${accentVar}, ${fallbackHex}) ${pct}%, transparent)`;
}

function oklabFg(accentVar: string, fallbackHex: string): string {
  return `color-mix(in oklab, var(${accentVar}, ${fallbackHex}) 82%, var(--fill-primary, currentColor))`;
}

function relationEdgeBadge(edge: ValueRelationEdge): { label: string; tone: string } {
  switch (edge.kind) {
    case "primary_over_derivative":
      return {
        label: edge.check === "candidate" ? "疑似同源解读" : "同源转述",
        tone: "--accent-teal",
      };
    case "redundant_retelling":
      return {
        label: edge.check === "candidate" ? "疑似原论文" : "一手原论文",
        tone: "--accent-green",
      };
    case "superseded_by":
      return { label: "更新版本", tone: "--accent-yellow" };
    case "same_work":
      return { label: "同作记录", tone: "--accent-blue" };
    case "complementary":
      return { label: "互补材料", tone: "--accent-teal" };
    default:
      return { label: "候选线索", tone: "--fill-secondary" };
  }
}

export interface RenderValueCardOptions {
  doc: Document;
  vm: ValueViewModel;
  valueTagPrefix: string;
  isLoading?: boolean;
  loadingStageText?: string;
  compact?: boolean;
  onEvaluate?: () => void;
  onOpenRubric?: () => void;
  onSelectManualTier?: (nextTier: ValueTierV2 | null) => void;
  onJumpToItem?: (itemKey: string) => void;
}

/**
 * High-signal, noise-reduced Learning Value Card (v2).
 * Follows content-first hierarchy, native <details> progressive disclosure,
 * color-mix(in oklab, ...) dark/light adaptive tokens, and strict separation of
 * intrinsic model score vs. manual user tag.
 */
export function renderLearningValueCard(opts: RenderValueCardOptions): HTMLElement {
  const {
    doc,
    vm,
    valueTagPrefix,
    isLoading = false,
    loadingStageText,
    compact = false,
    onEvaluate,
    onOpenRubric,
    onSelectManualTier,
    onJumpToItem,
  } = opts;

  const snap = vm.snapshot;
  const audit = snap?.audit ?? null;
  const result = snap?.result;
  const relation = vm.relation;
  const decision = vm.decision;
  const hint = vm.hint;
  const manualTier = vm.manualTier ?? null;

  const isRated = result?.state === "rated";
  const isPending = result?.state === "pending";
  const ratedMeta = isRated ? VALUE_TIER_V2_META[result.tier] : null;

  const card = h(doc, "section", {
    "aria-label": "单篇学习价值研判",
    style: isRated && ratedMeta
      ? `display:flex;flex-direction:column;gap:8px;padding:${compact ? "9px 10px" : "10px 12px"};border-radius:9px;border:1px solid ${oklabBorder(
          ratedMeta.accentVar,
          ratedMeta.fallbackHex,
          34,
        )};background:${oklabTint(
          ratedMeta.accentVar,
          ratedMeta.fallbackHex,
          6,
        )};font-variant-numeric:tabular-nums;`
      : isPending
      ? `display:flex;flex-direction:column;gap:8px;padding:${compact ? "9px 10px" : "10px 12px"};border-radius:9px;border:1px solid ${oklabBorder(
          "--accent-yellow",
          "#d97706",
          36,
        )};background:${oklabTint(
          "--accent-yellow",
          "#d97706",
          6,
        )};font-variant-numeric:tabular-nums;`
      : `display:flex;flex-direction:column;gap:8px;padding:${compact ? "9px 10px" : "10px 12px"};border-radius:9px;border:1px dashed var(--color-border, rgba(128,128,128,0.34));background:var(--material-mix-quinary, rgba(128,128,128,0.03));font-variant-numeric:tabular-nums;`,
  });

  // =========================================================================
  // 1. Header Row: Primary Verdict Badge + Actions
  // =========================================================================
  const header = h(doc, "div", {
    style:
      "display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;",
  });

  const headLeft = h(doc, "div", {
    style: "display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;",
  });

  if (isRated && ratedMeta) {
    const tierBadge = h(doc, "span", {
      style: `display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:700;white-space:nowrap;border:1px solid ${oklabBorder(
        ratedMeta.accentVar,
        ratedMeta.fallbackHex,
        40,
      )};background:${oklabTint(
        ratedMeta.accentVar,
        ratedMeta.fallbackHex,
        18,
      )};color:${oklabFg(ratedMeta.accentVar, ratedMeta.fallbackHex)};`,
    });
    tierBadge.appendChild(createSvgIcon(doc, "award", 12));
    tierBadge.appendChild(doc.createTextNode(`${result.tier} · ${result.score} / 100`));
    headLeft.appendChild(tierBadge);

    headLeft.appendChild(
      h(
        doc,
        "span",
        { style: "font-weight:600;font-size:11.5px;white-space:nowrap;" },
        ratedMeta.meaning,
      ),
    );
  } else if (isPending) {
    const pendBadge = h(
      doc,
      "span",
      {
        style: `display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:700;white-space:nowrap;border:1px solid ${oklabBorder(
          "--accent-yellow",
          "#d97706",
          42,
        )};background:${oklabTint("--accent-yellow", "#d97706", 16)};color:${oklabFg(
          "--accent-yellow",
          "#d97706",
        )};`,
      },
      "◌ 待核 · 暂无正式分",
    );
    headLeft.appendChild(pendBadge);
  } else if (hint) {
    const hintBadge = h(
      doc,
      "span",
      {
        style: `display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;white-space:nowrap;border:1px solid ${oklabBorder(
          "--accent-teal",
          "#3b8fa8",
          36,
        )};background:${oklabTint("--accent-teal", "#3b8fa8", 14)};color:${oklabFg(
          "--accent-teal",
          "#3b8fa8",
        )};`,
      },
      "首遍筛选 · 未做五维深评",
    );
    headLeft.appendChild(hintBadge);
  } else {
    const titleSpan = h(doc, "span", {
      style:
        "display:inline-flex;align-items:center;gap:5px;font-weight:700;font-size:12px;white-space:nowrap;",
    });
    titleSpan.appendChild(createSvgIcon(doc, "award", 13));
    titleSpan.appendChild(doc.createTextNode("学习价值研判 (v2)"));
    headLeft.appendChild(titleSpan);
  }

  const headRight = h(doc, "div", {
    style: "display:flex;align-items:center;gap:4px;flex-shrink:0;",
  });

  if (onEvaluate) {
    const btnEval = h(doc, "button", {
      type: "button",
      title: "执行严格输入隔离的五维深度学习价值审计（绝不改动当前目录）",
      style: snap
        ? "display:inline-flex;align-items:center;gap:3px;padding:3px 8px;border-radius:6px;border:1px solid var(--color-border, rgba(128,128,128,0.34));background:transparent;color:inherit;cursor:pointer;font-size:11px;white-space:nowrap;"
        : "display:inline-flex;align-items:center;gap:3px;padding:3px 9px;border-radius:6px;border:1px solid var(--accent-teal, #3b8fa8);background:var(--accent-teal, #3b8fa8);color:#fff;cursor:pointer;font-size:11px;font-weight:600;white-space:nowrap;",
    });
    btnEval.appendChild(createSvgIcon(doc, "sparkles", 11));
    btnEval.appendChild(
      doc.createTextNode(
        isLoading
          ? "深度审计中..."
          : isPending
          ? "重检并重评"
          : snap
          ? "重新评估"
          : "评估学习价值",
      ),
    );
    btnEval.disabled = isLoading;
    btnEval.addEventListener("click", onEvaluate);
    headRight.appendChild(btnEval);
  }

  if (onOpenRubric) {
    const btnRubric = h(
      doc,
      "button",
      {
        type: "button",
        title: "查看或自定义个人学习价值标尺",
        style:
          "padding:3px 6px;border-radius:6px;border:1px solid var(--color-border, rgba(128,128,128,0.3));background:transparent;color:inherit;cursor:pointer;font-size:10.5px;opacity:0.82;white-space:nowrap;",
      },
      "标尺",
    );
    btnRubric.addEventListener("click", onOpenRubric);
    headRight.appendChild(btnRubric);
  }

  header.appendChild(headLeft);
  header.appendChild(headRight);
  card.appendChild(header);

  if (isLoading && loadingStageText) {
    const liveBar = h(
      doc,
      "div",
      {
        role: "status",
        "aria-live": "polite",
        style: `padding:5px 8px;border-radius:6px;font-size:11px;font-weight:500;border:1px solid ${oklabBorder(
          "--accent-teal",
          "#3b8fa8",
          36,
        )};background:${oklabTint("--accent-teal", "#3b8fa8", 11)};color:${oklabFg(
          "--accent-teal",
          "#3b8fa8",
        )};`,
      },
      loadingStageText,
    );
    card.appendChild(liveBar);
  }

  // =========================================================================
  // 2. Fact Chips Row (Static state badges — never look like buttons, nowrap)
  // =========================================================================
  const source = audit?.source ?? hint?.source;
  const facts: Array<{ text: string; title?: string; accent?: string }> = [];

  if (source) {
    facts.push({
      text: formatSourceClassLabel(source),
      title: source.basis?.text || "依据目标材料识别的体裁与一手性",
      accent: source.origin === "primary" ? "--accent-teal" : undefined,
    });
  }
  if (snap?.evidence) {
    const covText = VALUE_COVERAGE_LABELS[snap.evidence.coverage];
    const issTexts = snap.evidence.issues
      .filter((i) => i !== "truncated")
      .map((i) => VALUE_ISSUE_LABELS[i]);
    facts.push({
      text: covText,
      title: issTexts.length > 0 ? `提取状态：${issTexts.join("；")}` : undefined,
      accent: snap.evidence.coverage === "sufficient" ? "--accent-green" : "--accent-yellow",
    });
    if (snap.evidence.issues.includes("css")) {
      facts.push({ text: "已过滤样式噪声", accent: "--accent-yellow" });
    }
  }
  if (relation && relation.edges.length > 0) {
    const primaryEdges = relation.edges.filter((e) => e.kind === "primary_over_derivative");
    const redundant = relation.edges.find((e) => e.kind === "redundant_retelling");
    const superseded = relation.edges.find((e) => e.kind === "superseded_by");
    if (superseded) {
      facts.push({ text: "库内有更新版本", accent: "--accent-yellow" });
    } else if (redundant) {
      facts.push({ text: "库内已有原始论文", accent: "--accent-green" });
    } else if (primaryEdges.length > 0) {
      facts.push({
        text: `原始来源 · ${primaryEdges.length} 篇同源线索`,
        accent: "--accent-teal",
      });
    } else {
      facts.push({ text: `库内 ${relation.edges.length} 篇相关线索` });
    }
  }
  if (vm.stale) {
    facts.push({ text: "旧版缓存 · 建议重评", accent: "--accent-yellow" });
  }

  if (facts.length > 0) {
    const chipRow = h(doc, "div", {
      style: "display:flex;flex-wrap:wrap;gap:5px;align-items:center;",
    });
    for (const f of facts) {
      const chip = h(
        doc,
        "span",
        {
          ...(f.title ? { title: f.title } : {}),
          style: f.accent
            ? `display:inline-flex;align-items:center;padding:1px 7px;border-radius:5px;font-size:10.5px;font-weight:500;white-space:nowrap;border:1px solid ${oklabBorder(
                f.accent,
                "#64748b",
                28,
              )};background:${oklabTint(f.accent, "#64748b", 10)};color:${oklabFg(
                f.accent,
                "#64748b",
              )};`
            : "display:inline-flex;align-items:center;padding:1px 7px;border-radius:5px;font-size:10.5px;white-space:nowrap;border:1px solid var(--color-border, rgba(128,128,128,0.24));background:var(--material-mix-quinary, rgba(128,128,128,0.06));opacity:0.86;",
        },
        f.text,
      );
      chipRow.appendChild(chip);
    }
    card.appendChild(chipRow);
  }

  // =========================================================================
  // 3. Core Learning Takeaway + Reading Action + Verification Question
  // =========================================================================
  const lesson = audit?.lesson ?? hint?.lesson ?? null;
  const question = audit?.question ?? hint?.question ?? decision?.verificationQuestion ?? null;

  if (!snap && !hint) {
    card.appendChild(
      h(
        doc,
        "div",
        { style: "font-size:11.5px;line-height:1.5;opacity:0.78;" },
        "点击「评估学习价值」，系统将清洗正文噪声、按五维第一性原理标尺（认知增益 / 机制解释 / 论证支撑 / 迁移能力 / 信息密度）做严格输入隔离审计，并独立核验与库内原论文/转述的关系（绝不修改当前目录）。",
      ),
    );
  }

  if (lesson) {
    const lessonBox = h(doc, "div", {
      style: `padding:6px 9px;border-radius:6px;border-left:3px solid ${
        isRated && ratedMeta
          ? `var(${ratedMeta.accentVar}, ${ratedMeta.fallbackHex})`
          : "var(--accent-teal, #3b8fa8)"
      };background:var(--material-mix-quinary, rgba(128,128,128,0.05));display:flex;flex-direction:column;gap:2px;`,
    });
    lessonBox.appendChild(
      h(
        doc,
        "div",
        { style: "font-size:10.5px;font-weight:700;opacity:0.72;letter-spacing:0.02em;" },
        isPending ? "当前可确认的核心主张" : "值得学什么",
      ),
    );
    lessonBox.appendChild(
      h(
        doc,
        "div",
        { style: "font-size:12px;font-weight:600;line-height:1.5;" },
        lesson.text,
      ),
    );
    card.appendChild(lessonBox);
  }

  // Primary-over-retelling / Superseded direct jump button
  if (decision?.preferredItem && onJumpToItem) {
    const jumpRow = h(doc, "div", {
      style: `display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:6px;border:1px solid ${oklabBorder(
        "--accent-green",
        "#16a34a",
        38,
      )};background:${oklabTint("--accent-green", "#16a34a", 10)};`,
    });
    const txtWrap = h(doc, "div", { style: "min-width:0;flex:1;" });
    txtWrap.appendChild(
      h(
        doc,
        "div",
        {
          style: `font-size:10.5px;font-weight:700;color:${oklabFg("--accent-green", "#16a34a")};`,
        },
        decision.headline,
      ),
    );
    txtWrap.appendChild(
      h(
        doc,
        "div",
        {
          style:
            "font-size:11.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;",
          title: decision.preferredItem.title || decision.preferredItem.itemKey,
        },
        decision.preferredItem.title || `[${decision.preferredItem.itemKey}]`,
      ),
    );
    const btnJump = h(
      doc,
      "button",
      {
        type: "button",
        style:
          "padding:3px 8px;border-radius:5px;border:1px solid var(--accent-green, #16a34a);background:var(--accent-green, #16a34a);color:#fff;cursor:pointer;font-size:11px;font-weight:600;white-space:nowrap;",
      },
      "打开原论文 →",
    );
    btnJump.addEventListener("click", () => {
      onJumpToItem(decision.preferredItem!.itemKey);
    });
    jumpRow.appendChild(txtWrap);
    jumpRow.appendChild(btnJump);
    card.appendChild(jumpRow);
  } else if (decision && (decision.focusLocators.length > 0 || isPending)) {
    const infoLines = h(doc, "div", {
      style: "display:flex;flex-direction:column;gap:3px;font-size:11.5px;line-height:1.45;",
    });
    if (decision.focusLocators.length > 0) {
      const row = h(doc, "div");
      row.appendChild(h(doc, "strong", { style: "opacity:0.78;" }, "建议重点："));
      row.appendChild(doc.createTextNode(decision.focusLocators.join(" → ")));
      infoLines.appendChild(row);
    }
    if (isPending) {
      const row = h(doc, "div", { style: "opacity:0.84;" });
      row.appendChild(h(doc, "strong", {}, "待核说明："));
      row.appendChild(doc.createTextNode(decision.reasons.join("；") || decision.headline));
      infoLines.appendChild(row);
    }
    card.appendChild(infoLines);
  }

  if (audit?.limitation) {
    const limRow = h(doc, "div", {
      style: "font-size:11.5px;line-height:1.45;opacity:0.86;",
    });
    limRow.appendChild(h(doc, "strong", { style: "opacity:0.8;" }, "需要注意："));
    limRow.appendChild(doc.createTextNode(audit.limitation.text));
    card.appendChild(limRow);
  }

  if (question) {
    const qRow = h(doc, "div", {
      style: "font-size:11.5px;line-height:1.45;opacity:0.88;",
    });
    qRow.appendChild(h(doc, "strong", { style: "opacity:0.8;" }, "最值得核查："));
    qRow.appendChild(doc.createTextNode(question));
    card.appendChild(qRow);
  }

  // =========================================================================
  // 4. Five-Axis Atomic Meter Grid (5 segmented blocks per axis)
  // =========================================================================
  if (audit && VALUE_AXES.some((k) => audit.marks[k] !== null)) {
    const grid = h(doc, "div", {
      style:
        "display:flex;flex-direction:column;gap:4px;padding:6px 8px;border-radius:6px;background:var(--material-mix-quinary, rgba(128,128,128,0.04));border:1px solid var(--color-border, rgba(128,128,128,0.16));",
    });

    for (const axis of VALUE_AXES) {
      const atom = audit.marks[axis];
      const meta = VALUE_AXIS_META[axis];
      const lvl = atom?.level ?? null;

      const row = h(doc, "div", {
        title: atom ? `${meta.label} (${lvl}/5)：${atom.why}` : `${meta.label}：当前证据不足以判定`,
        style:
          "display:grid;grid-template-columns:58px 1fr 26px;align-items:center;gap:7px;font-size:11px;",
      });

      row.appendChild(
        h(doc, "span", { style: "opacity:0.8;white-space:nowrap;" }, meta.shortLabel),
      );

      const bar = h(doc, "div", {
        "aria-hidden": "true",
        style: "display:grid;grid-template-columns:repeat(5, 1fr);gap:3px;height:6px;",
      });

      const barAccent =
        lvl === null
          ? "--fill-secondary"
          : lvl >= 4
          ? "--accent-green"
          : lvl === 3
          ? "--accent-blue"
          : "--accent-yellow";
      const barHex =
        lvl === null ? "#94a3b8" : lvl >= 4 ? "#16a34a" : lvl === 3 ? "#2563eb" : "#d97706";

      for (let step = 1; step <= 5; step++) {
        const filled = lvl !== null && step <= lvl;
        bar.appendChild(
          h(doc, "span", {
            style: filled
              ? `border-radius:2px;background:var(${barAccent}, ${barHex});opacity:0.88;`
              : "border-radius:2px;background:var(--color-border, rgba(128,128,128,0.22));opacity:0.45;",
          }),
        );
      }
      row.appendChild(bar);

      row.appendChild(
        h(
          doc,
          "span",
          {
            style: `text-align:right;font-weight:${lvl !== null ? "700" : "400"};opacity:${
              lvl !== null ? "0.95" : "0.5"
            };`,
          },
          lvl !== null ? String(lvl) : "—",
        ),
      );
      grid.appendChild(row);
    }

    if (isRated && result.caps.length > 0) {
      grid.appendChild(
        h(
          doc,
          "div",
          { style: "font-size:10px;opacity:0.68;margin-top:2px;" },
          `原始加权 ${result.raw} → 门控后 ${result.score}（${result.caps.join(", ")}）`,
        ),
      );
    }

    card.appendChild(grid);
  }

  // =========================================================================
  // 5. Progressive Disclosure (<details>): Verbatim Evidence & Library Relations
  // =========================================================================
  const hasEvidenceDetails = Boolean(
    audit &&
      (audit.source.basis ||
        audit.lesson ||
        audit.limitation ||
        VALUE_AXES.some((k) => audit.marks[k] !== null)),
  );
  const hasRelations = Boolean(relation && relation.edges.length > 0);

  if (hasEvidenceDetails || hasRelations) {
    const disclosureWrap = h(doc, "div", {
      style: "display:flex;flex-direction:column;gap:5px;",
    });

    if (hasEvidenceDetails && audit) {
      const locatorMap = new Map<string, string>();
      for (const s of snap?.evidence.sources ?? []) {
        locatorMap.set(s.id, s.locator);
      }

      const det = h(doc, "details", {
        style:
          "border:1px solid var(--color-border, rgba(128,128,128,0.2));border-radius:6px;padding:4px 8px;background:var(--color-background, transparent);",
      });
      det.appendChild(
        h(
          doc,
          "summary",
          {
            style:
              "cursor:pointer;font-size:11px;font-weight:600;opacity:0.82;user-select:none;padding:2px 0;",
          },
          "查看原文依据与逐维说明",
        ),
      );

      const detBody = h(doc, "div", {
        style:
          "display:flex;flex-direction:column;gap:6px;margin-top:6px;padding-top:6px;border-top:1px solid var(--color-border, rgba(128,128,128,0.16));font-size:11px;line-height:1.45;",
      });

      if (snap?.trace && snap.trace.length > 0) {
        const traceBox = h(doc, "div", {
          style:
            "padding:5px 7px;border-radius:5px;background:var(--material-mix-quinary, rgba(128,128,128,0.06));font-size:10.5px;opacity:0.84;display:flex;flex-direction:column;gap:2px;",
        });
        traceBox.appendChild(h(doc, "strong", {}, "长文分段与 Agent 翻阅轨迹："));
        for (const step of snap.trace) {
          traceBox.appendChild(h(doc, "div", {}, `• ${step}`));
        }
        detBody.appendChild(traceBox);
      }

      if (audit.source.basis) {
        const bDiv = h(doc, "div");
        bDiv.appendChild(h(doc, "strong", {}, "信源依据："));
        bDiv.appendChild(doc.createTextNode(audit.source.basis.text));
        detBody.appendChild(bDiv);
      }

      for (const axis of VALUE_AXES) {
        const atom = audit.marks[axis];
        if (!atom) continue;
        const block = h(doc, "div", {
          style: "display:flex;flex-direction:column;gap:2px;",
        });
        const headLine = h(doc, "div");
        headLine.appendChild(
          h(doc, "strong", {}, `${VALUE_AXIS_META[axis].label} (${atom.level}/5)：`),
        );
        headLine.appendChild(doc.createTextNode(atom.why));
        block.appendChild(headLine);

        for (const ref of atom.refs) {
          const loc = locatorMap.get(ref.id) || ref.id;
          block.appendChild(
            h(
              doc,
              "div",
              {
                style:
                  "padding-left:8px;border-left:2px solid var(--color-border, rgba(128,128,128,0.35));opacity:0.74;font-size:10.5px;font-style:italic;word-break:break-word;",
              },
              `[${loc}] “${ref.quote}”`,
            ),
          );
        }
        detBody.appendChild(block);
      }

      if (audit.limitation) {
        const lBlock = h(doc, "div");
        lBlock.appendChild(h(doc, "strong", {}, "内容边界："));
        lBlock.appendChild(doc.createTextNode(audit.limitation.text));
        detBody.appendChild(lBlock);
      }

      det.appendChild(detBody);
      disclosureWrap.appendChild(det);
    }

    if (hasRelations && relation) {
      const detRel = h(doc, "details", {
        style:
          "border:1px solid var(--color-border, rgba(128,128,128,0.2));border-radius:6px;padding:4px 8px;background:var(--color-background, transparent);",
      });
      detRel.appendChild(
        h(
          doc,
          "summary",
          {
            style:
              "cursor:pointer;font-size:11px;font-weight:600;opacity:0.82;user-select:none;padding:2px 0;",
          },
          `查看库内关联材料 (${relation.edges.length})`,
        ),
      );

      const relBody = h(doc, "div", {
        style:
          "display:flex;flex-direction:column;gap:5px;margin-top:6px;padding-top:6px;border-top:1px solid var(--color-border, rgba(128,128,128,0.16));font-size:11px;",
      });

      for (const edge of relation.edges) {
        const badge = relationEdgeBadge(edge);
        const row = h(doc, "div", {
          style: "display:flex;align-items:flex-start;justify-content:space-between;gap:6px;",
        });
        const left = h(doc, "div", { style: "flex:1;min-width:0;" });
        const line1 = h(doc, "div", {
          style: "display:flex;align-items:center;gap:5px;flex-wrap:wrap;",
        });
        line1.appendChild(
          h(
            doc,
            "span",
            {
              style: `padding:0 5px;border-radius:4px;font-size:10px;font-weight:600;white-space:nowrap;border:1px solid ${oklabBorder(
                badge.tone,
                "#64748b",
                32,
              )};background:${oklabTint(badge.tone, "#64748b", 12)};color:${oklabFg(
                badge.tone,
                "#64748b",
              )};`,
            },
            badge.label,
          ),
        );
        line1.appendChild(
          h(
            doc,
            "span",
            { style: "font-size:10px;opacity:0.65;white-space:nowrap;" },
            edge.check === "id_verified" ? "标识已核" : "候选线索",
          ),
        );
        left.appendChild(line1);

        const titleEl = onJumpToItem
          ? h(
              doc,
              "a",
              {
                href: "#",
                style:
                  "display:block;margin-top:2px;color:inherit;text-decoration:underline;cursor:pointer;word-break:break-word;",
              },
              `${edge.to.title || edge.to.itemKey}${edge.to.year ? ` (${edge.to.year})` : ""}`,
            )
          : h(
              doc,
              "div",
              { style: "margin-top:2px;word-break:break-word;" },
              `${edge.to.title || edge.to.itemKey}${edge.to.year ? ` (${edge.to.year})` : ""}`,
            );

        if (onJumpToItem) {
          titleEl.addEventListener("click", (ev) => {
            ev.preventDefault();
            onJumpToItem(edge.to.itemKey);
          });
        }
        left.appendChild(titleEl);
        left.appendChild(
          h(doc, "div", { style: "font-size:10.5px;opacity:0.68;" }, edge.reason),
        );
        row.appendChild(left);
        relBody.appendChild(row);
      }

      detRel.appendChild(relBody);
      disclosureWrap.appendChild(detRel);
    }

    card.appendChild(disclosureWrap);
  }

  // =========================================================================
  // 6. Manual User Tag Bar (Strictly decoupled from model score)
  // =========================================================================
  if (onSelectManualTier) {
    const tagBar = h(doc, "div", {
      style:
        "display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding-top:4px;border-top:1px solid var(--color-border, rgba(128,128,128,0.16));",
    });

    const tagLabel = h(doc, "span", {
      style: "display:inline-flex;align-items:center;gap:4px;font-size:10.5px;opacity:0.76;",
    });
    tagLabel.appendChild(createSvgIcon(doc, "tag", 10));
    tagLabel.appendChild(
      doc.createTextNode(
        manualTier
          ? `我的标记：${formatValueTag(manualTier, valueTagPrefix)}${
              isPending ? "（历史标记已保留）" : ""
            }`
          : "我的标记：",
      ),
    );

    const pills = h(doc, "div", { style: "display:flex;align-items:center;gap:4px;" });
    for (const tierOpt of ["S", "A", "B", "C"] as ValueTierV2[]) {
      const isTagged = manualTier === tierOpt;
      const isModelMatch = isRated && result.tier === tierOpt;
      const tMeta = VALUE_TIER_V2_META[tierOpt];
      const pillBtn = h(
        doc,
        "button",
        {
          type: "button",
          "aria-pressed": isTagged ? "true" : "false",
          title: isTagged
            ? `点击移除标签 ${formatValueTag(tierOpt, valueTagPrefix)}`
            : `写入 Zotero 标签 ${formatValueTag(tierOpt, valueTagPrefix)}`,
          style: isTagged
            ? `padding:1px 8px;border-radius:999px;font-size:10.5px;font-weight:700;cursor:pointer;white-space:nowrap;border:1px solid var(${tMeta.accentVar}, ${tMeta.fallbackHex});background:var(${tMeta.accentVar}, ${tMeta.fallbackHex});color:#fff;`
            : isModelMatch
            ? `padding:1px 8px;border-radius:999px;font-size:10.5px;font-weight:600;cursor:pointer;white-space:nowrap;border:1px solid ${oklabBorder(
                tMeta.accentVar,
                tMeta.fallbackHex,
                42,
              )};background:${oklabTint(tMeta.accentVar, tMeta.fallbackHex, 14)};color:${oklabFg(
                tMeta.accentVar,
                tMeta.fallbackHex,
              )};`
            : "padding:1px 8px;border-radius:999px;font-size:10.5px;cursor:pointer;white-space:nowrap;border:1px solid var(--color-border, rgba(128,128,128,0.3));background:transparent;color:inherit;opacity:0.8;",
        },
        isTagged ? `✓ ${tierOpt}` : tierOpt,
      );
      pillBtn.addEventListener("click", () => {
        pillBtn.disabled = true;
        onSelectManualTier(isTagged ? null : tierOpt);
      });
      pills.appendChild(pillBtn);
    }

    tagBar.appendChild(tagLabel);
    tagBar.appendChild(pills);
    card.appendChild(tagBar);
  }

  return card;
}
