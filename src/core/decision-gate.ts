import type {
  BM25QueryResult,
  CollectionNode,
  ItemDocument,
  LLMRecommendation,
  PluginConfig,
  RecommendationResult,
  SelectedCollection,
} from "./types.ts";

export interface DecisionInput {
  item: ItemDocument;
  bm25: BM25QueryResult;
  llm: LLMRecommendation | null;
  collectionsByKey: Map<string, CollectionNode>;
  config: PluginConfig;
  allowAutoFile: boolean;
  errorMessage?: string;
}

/**
 * Evaluate BM25 + optional LLM recommendation through the 3-tier confidence gate.
 * Pure function with zero side effects — Zotero write happens only if caller acts on Tier 1.
 */
export function evaluateRecommendation(input: DecisionInput): RecommendationResult {
  const {
    item,
    bm25,
    llm,
    collectionsByKey,
    config,
    allowAutoFile,
    errorMessage,
  } = input;

  const existingLeafKeys: string[] = [];
  const existingNonLeafKeys: string[] = [];
  for (const ck of item.collectionKeys) {
    const col = collectionsByKey.get(ck);
    if (!col) continue;
    if (col.isLeaf) existingLeafKeys.push(ck);
    else existingNonLeafKeys.push(ck);
  }

  const candidateRankByKey = new Map<string, number>();
  for (const c of bm25.candidates) {
    candidateRankByKey.set(c.collectionKey, c.finalRank);
  }

  // --- Tier 3: Pure BM25 Offline Fallback ---
  if (!llm || !llm.primary) {
    const top1 = bm25.candidates[0];
    const top2 = bm25.candidates[1];
    const selected: SelectedCollection[] = [];

    if (top1 && top1.rrfScore > 0) {
      selected.push({
        key: top1.collectionKey,
        name: top1.collectionName,
        path: top1.path,
        role: "primary",
        reason: `BM25 双通道最高匹配（画像 #${top1.channelARank}，近邻 #${top1.channelBRank}）`,
        bm25Rank: top1.finalRank,
        fromFallbackDirectory: false,
      });

      // Suggest 1 secondary if close enough to top1
      if (
        config.maxCollections >= 2 &&
        top2 &&
        top2.rrfScore >= top1.rrfScore * 0.72
      ) {
        selected.push({
          key: top2.collectionKey,
          name: top2.collectionName,
          path: top2.path,
          role: "secondary",
          reason: `BM25 候选次优匹配（画像 #${top2.channelARank}，近邻 #${top2.channelBRank}）`,
          bm25Rank: top2.finalRank,
          fromFallbackDirectory: false,
        });
      }
    }

    const relativeMargin =
      top1 && top1.rrfScore > 0
        ? top2
          ? Math.min(0.75, 0.45 + 0.3 * ((top1.rrfScore - top2.rrfScore) / top1.rrfScore))
          : 0.65
        : 0;

    return {
      itemID: item.id,
      itemKey: item.key,
      itemTitle: item.title,
      tier: "bm25-offline",
      engine: "bm25-only",
      selected,
      candidates: bm25.candidates,
      confidence: Number(relativeMargin.toFixed(3)),
      gateReasons: [
        errorMessage
          ? `LLM 不可用已降级为离线 BM25：${errorMessage}`
          : "未配置 LLM API 或处于纯 BM25 模式（离线降级永不自动写入）",
      ],
      suggestedTags: [],
      possibleDuplicate: bm25.possibleDuplicate,
      insufficientContent: bm25.insufficientContent,
      existingLeafKeys,
      existingNonLeafKeys,
      createdAt: new Date().toISOString(),
      applied: false,
      errorMessage,
    };
  }

  // --- Hybrid BM25 + LLM Mode ---
  const selected: SelectedCollection[] = [];
  const primaryCol = collectionsByKey.get(llm.primary.key);
  const primaryBm25Rank = candidateRankByKey.get(llm.primary.key) ?? null;

  if (primaryCol) {
    selected.push({
      key: primaryCol.key,
      name: primaryCol.name,
      path: primaryCol.path,
      role: "primary",
      reason: llm.primary.reason || "LLM 判定为核心主归属",
      bm25Rank: primaryBm25Rank,
      fromFallbackDirectory: primaryBm25Rank === null,
    });
  }

  for (const sec of llm.secondary) {
    if (selected.length >= config.maxCollections) break;
    const secCol = collectionsByKey.get(sec.key);
    if (!secCol) continue;
    const rank = candidateRankByKey.get(sec.key) ?? null;
    selected.push({
      key: secCol.key,
      name: secCol.name,
      path: secCol.path,
      role: "secondary",
      reason: sec.reason || "LLM 判定为跨维副归属",
      bm25Rank: rank,
      fromFallbackDirectory: rank === null,
    });
  }

  // Gate checks for Tier 1 (Auto-File)
  const gateReasons: string[] = [];
  let canAutoFile = allowAutoFile && config.mode === "hybrid-auto";

  if (!allowAutoFile) {
    gateReasons.push("手动推荐触发，等待用户确认应用");
  } else if (config.mode !== "hybrid-auto") {
    gateReasons.push(`当前运行模式为 ${config.mode}，仅推荐不自动写入`);
  }

  if (selected.length === 0) {
    canAutoFile = false;
    gateReasons.push("未生成合法目标 Collection");
  }

  // Protect items already manually filed into valid leaf collection(s)
  if (existingLeafKeys.length > 0) {
    canAutoFile = false;
    gateReasons.push("条目已归入合法叶节点，保护现有分类不自动覆盖");
  }

  if (bm25.insufficientContent) {
    canAutoFile = false;
    gateReasons.push("条目有效文本过短（<30 字符），禁止静默自动归档");
  }

  if (llm.needsReview) {
    canAutoFile = false;
    gateReasons.push("LLM 标记为边界模糊（needs_review=true），需人工复核");
  }

  if (llm.confidence < config.autoFileThreshold) {
    canAutoFile = false;
    gateReasons.push(
      `LLM 置信度 ${llm.confidence.toFixed(2)} 低于自动归档阈值 ${config.autoFileThreshold.toFixed(2)}`,
    );
  }

  // Recall-Judge Alignment: BM25 is the high-recall candidate retriever (Top-K, ~94% recall)
  // and LLM is the precision judge. Approve auto-file whenever LLM's primary is inside
  // BM25's recalled Top-K candidate pool (not an out-of-pool fallback pick).
  const inBM25RecallPool = primaryBm25Rank !== null;

  if (!inBM25RecallPool) {
    canAutoFile = false;
    gateReasons.push("LLM 选择了 BM25 召回池（Top-K）之外的兜底目录，强制转人工确认");
  }

  if (bm25.possibleDuplicate) {
    canAutoFile = false;
    gateReasons.push(`疑似与既有条目 [${bm25.possibleDuplicate.itemKey}] 重复，暂不自动归档`);
  }

  if (canAutoFile) {
    gateReasons.push(
      `BM25 成功召回（#${primaryBm25Rank}）且 LLM 精准判定高置信（${llm.confidence.toFixed(2)} >= ${config.autoFileThreshold.toFixed(2)}）`,
    );
  }

  return {
    itemID: item.id,
    itemKey: item.key,
    itemTitle: item.title,
    tier: canAutoFile ? "auto-filed" : "needs-review",
    engine: "hybrid-llm",
    selected,
    candidates: bm25.candidates,
    confidence: llm.confidence,
    gateReasons,
    suggestedTags: llm.suggestedTags,
    valueHint: llm.valueHint,
    valueAssessment: llm.valueAssessment,
    possibleDuplicate: bm25.possibleDuplicate,
    insufficientContent: bm25.insufficientContent,
    existingLeafKeys,
    existingNonLeafKeys,
    createdAt: new Date().toISOString(),
    applied: false,
  };
}
