import { describe, expect, it } from "vitest";
import { DualChannelBM25Engine } from "../src/core/bm25-engine.ts";
import { evaluateRecommendation } from "../src/core/decision-gate.ts";
import {
  buildLLMPrompt,
  extractJsonObject,
  parseValueAssessmentObject,
  requestLLMRecommendation,
  requestStandaloneValueAuditV2,
  sanitizeLLMRecommendation,
} from "../src/core/llm-client.ts";
import {
  buildSmartFulltextExcerpt,
  buildStructuredValueEvidence,
  extractCleanHtmlDocument,
  filterNonReferenceSections,
  inspectTextContamination,
  splitPlainTextIntoSections,
} from "../src/zotero/extractor.ts";
import {
  buildSemanticChunks,
  searchFullSections,
  shouldUseLongDocPipeline,
} from "../src/core/long-doc-agent.ts";
import {
  buildStandaloneValuePromptV2,
  deriveReadingDecision,
  finalizeValueAudit,
  gradeIntrinsicValue,
  parseValueAuditStrict,
  segmentContainsQuote,
  type ValueAudit,
  type ValueEvidence,
  type ValueLevel,
} from "../src/core/value-v2.ts";
import {
  buildOfflineColdStartSpec,
  buildStandaloneValuePrompt,
  createDefaultPromptProfile,
  createDefaultValueRubric,
  formatValueTag,
  importMarkdownIntoProfile,
  isCollectionSpecDrifted,
  isValueTag,
  normalizePromptProfile,
  parseColdStartSpecJson,
  parseValueTierFromTags,
  promptProfileToRuleSet,
} from "../src/core/prompt-manager.ts";
import {
  decodeSyncNoteHtml,
  encodeSyncNoteHtml,
  mergePromptProfiles,
} from "../src/core/sync-merge.ts";
import {
  parseTaxonomyMarkdown,
  selectRelevantDisambiguationRules,
} from "../src/core/taxonomy-parser.ts";
import {
  extractArxivId,
  titleTokenSimilarity,
  tokenizeWeighted,
} from "../src/core/tokenizer.ts";
import {
  DEFAULT_CONFIG,
  type CollectionNode,
  type ItemDocument,
} from "../src/core/types.ts";

function makeItem(partial: Partial<ItemDocument> & { key: string; title: string }): ItemDocument {
  return {
    id: Math.floor(Math.random() * 100000),
    libraryID: 1,
    itemType: "journalArticle",
    abstractNote: "",
    tags: [],
    creators: [],
    publicationTitle: "",
    date: "2026-05-01",
    notesExcerpt: "",
    fulltextExcerpt: "",
    collectionKeys: [],
    dateModified: "2026-05-01T00:00:00Z",
    ...partial,
  };
}

describe("Bilingual Tokenizer", () => {
  it("handles camelCase, kebab-case, acronyms, and Chinese bigrams", () => {
    const tokens = tokenizeWeighted(
      "LongMemEval: Agent-Skills与上下文工程中的KV-Cache优化",
      { includeEnBigrams: true },
    );
    expect(tokens.has("longmemeval")).toBe(true);
    expect(tokens.has("long")).toBe(true);
    expect(tokens.has("eval")).toBe(true);
    expect(tokens.has("agent")).toBe(true);
    expect(tokens.has("skills")).toBe(true);
    expect(tokens.has("kv")).toBe(true);
    expect(tokens.has("上下")).toBe(true);
    expect(tokens.has("下文")).toBe(true);
    expect(tokens.has("工程")).toBe(true);
    expect(tokens.get("上下")).toBeGreaterThan(tokens.get("上") ?? 0);
  });

  it("extracts arXiv IDs and computes title similarity", () => {
    expect(extractArxivId("https://arxiv.org/abs/2504.12345v2")).toBe("2504.12345");
    expect(
      titleTokenSimilarity(
        "Darwin Gödel Machine: Open-Ended Evolution of Self-Improving Agents",
        "Darwin Godel Machine - Open Ended Evolution of Self Improving Agents",
      ),
    ).toBeGreaterThan(0.75);
  });
});

const SAMPLE_TAXONOMY_MD = `# Collection Taxonomy Standard

## 1. 设计原则
- **职责正交**：每个叶节点代表一个清晰的研究主题边界，避免重叠。
- **单主归属 + 可选副归属**：每篇文献有且仅有 1 个主归属，跨领域论文可附加 1–2 个副归属。

---

## 2. 目录定义
- \`self-improvement-and-evolution\` (\`RS9EV27K\`) — 递归自我改进、自主进化与开放式自我迭代系统
- \`agent-skills-and-workflows\` (\`SK8WF43M\`) — 模块化 SKILL.md 技能工程、工作流编排与程序性技能库
- \`ai-native-software-and-engineering\` (\`AN6SE92P\`) — AI-Native 软件工程、端到端编码智能体与研发基础设施
- \`evaluation-and-benchmark-methods\` (\`BPGVQ77D\`) — 评测基准、自动裁判模型（LLM-as-a-Judge）与评测方法论
- \`agent-architecture-and-harness\` (\`PPE45LKN\`) — 智能体总体系统架构、Harness 控制循环与多智能体编排

## 3. 易混淆边界消歧规则
| 易混淆组合 | 首问 | 判定标准 |
| --- | --- | --- |
| \`agent-skills-and-workflows\` (\`SK8WF43M\`) vs \`agent-architecture-and-harness\` (\`PPE45LKN\`) | 贡献是技能封装还是整体控制循环？ | 聚焦可复用 SKILL.md 技能封装归 \`SK8WF43M\`；聚焦整体控制循环与 Harness 架构归 \`PPE45LKN\` |
| \`evaluation-and-benchmark-methods\` (\`BPGVQ77D\`) vs 领域专题目录 | 核心贡献是否是新基准或评测器？ | 核心贡献是新基准或评测框架归 \`BPGVQ77D\`，并可将领域目录作为副归属 |
`;

describe("Taxonomy Markdown Parser", () => {
  it("parses taxonomy Markdown descriptions, framework logic, and disambiguation rules", () => {
    const rules = parseTaxonomyMarkdown(SAMPLE_TAXONOMY_MD, "sample-taxonomy.md");

    expect(Object.keys(rules.descriptionsByKey).length).toBe(5);
    expect(rules.descriptionsByKey["RS9EV27K"]).toContain("递归自我改进");
    expect(rules.descriptionsByKey["SK8WF43M"]).toContain("SKILL.md");
    expect(rules.descriptionsByKey["AN6SE92P"]).toContain("AI-Native");
    expect(rules.disambiguationRules.length).toBe(2);

    const selected = selectRelevantDisambiguationRules(
      rules,
      ["SK8WF43M", "BPGVQ77D", "PPE45LKN"],
      ["agent-skills-and-workflows", "evaluation-and-benchmark-methods", "agent-architecture-and-harness"],
    );
    expect(selected.length).toBeGreaterThanOrEqual(1);
    expect(selected.some((r) => r.mentionedKeys.includes("BPGVQ77D"))).toBe(true);
  });
});

describe("DualChannelBM25Engine", () => {
  const collections: CollectionNode[] = [
    {
      id: 1,
      key: "PARENT01",
      name: "01-computing-and-information-science",
      parentKey: null,
      path: "01-computing-and-information-science",
      depth: 0,
      isLeaf: false,
      itemCount: 0,
      libraryID: 1,
    },
    {
      id: 2,
      key: "MEGA0001",
      name: "model-architecture-and-attention",
      parentKey: "PARENT01",
      path: "01-computing-and-information-science/model-architecture-and-attention",
      depth: 1,
      isLeaf: true,
      itemCount: 50,
      libraryID: 1,
    },
    {
      id: 3,
      key: "TINY0002",
      name: "geospatial-data-and-analysis",
      parentKey: "PARENT01",
      path: "01-computing-and-information-science/geospatial-data-and-analysis",
      depth: 1,
      isLeaf: true,
      itemCount: 2,
      libraryID: 1,
    },
    {
      id: 4,
      key: "ZERO0003",
      name: "self-improvement-and-evolution",
      parentKey: "PARENT01",
      path: "01-computing-and-information-science/self-improvement-and-evolution",
      depth: 1,
      isLeaf: true,
      itemCount: 0,
      libraryID: 1,
    },
  ];

  const rules = parseTaxonomyMarkdown(`
- \`model-architecture-and-attention\` (\`MEGA0001\`) — Transformer, Mamba, MoE architecture and attention variants
- \`geospatial-data-and-analysis\` (\`TINY0002\`) — GIS, spatial trajectory indexing, satellite maps, H3 grid
- \`self-improvement-and-evolution\` (\`ZERO0003\`) — Recursive self-improvement (RSI), self-evolving agents, Darwin Godel Machine
`);

  it("resists severe class imbalance and supports 0-item cold-start collections", () => {
    const items: ItemDocument[] = [];
    // 50 mega-class papers
    for (let i = 0; i < 50; i++) {
      items.push(
        makeItem({
          key: `M${String(i).padStart(7, "0")}`,
          title: `Sparse Attention Variant ${i} for Transformer Models`,
          abstractNote:
            "We propose a novel attention mechanism for transformer architectures with linear complexity and MoE routing.",
          collectionKeys: ["MEGA0001"],
        }),
      );
    }
    // Only 2 tiny-class papers
    items.push(
      makeItem({
        key: "G0000001",
        title: "Spatial Indexing of Urban Trajectories with H3 Hexagonal Grids",
        abstractNote: "Geospatial trajectory indexing and GIS map matching at city scale.",
        collectionKeys: ["TINY0002"],
      }),
      makeItem({
        key: "G0000002",
        title: "Satellite Imagery Analysis for Geospatial Road Networks",
        abstractNote: "Map topology extraction from satellite remote sensing geospatial data.",
        collectionKeys: ["TINY0002"],
      }),
    );

    const engine = new DualChannelBM25Engine();
    engine.buildSync(items, collections, rules, { leafOnly: true });

    // Query targeting the 2-item tiny class
    const geoQuery = makeItem({
      key: "NEWGEO01",
      title: "Attention-based Geospatial Trajectory Forecasting on H3 Grids",
      abstractNote:
        "Even though it uses an attention layer, the core problem is GIS spatial trajectory map analysis on hexagonal grids.",
    });
    const geoRes = engine.query(geoQuery, { topK: 5 });
    expect(geoRes.candidates[0]?.collectionKey).toBe("TINY0002");
    expect(geoRes.candidates[0]?.exemplars.length).toBeGreaterThan(0);

    // Query targeting the 0-item cold-start collection
    const rsiQuery = makeItem({
      key: "NEWRSI01",
      title: "Darwin Godel Machine: Recursive Self-Improvement in Evolving Agents",
      abstractNote: "Open-ended self-evolving agent that rewrites its own codebase recursively.",
    });
    const rsiRes = engine.query(rsiQuery, { topK: 5 });
    expect(rsiRes.candidates[0]?.collectionKey).toBe("ZERO0003");

    // Serialization round-trip preserves rankings
    const snap = engine.serialize();
    const restored = new DualChannelBM25Engine();
    restored.deserialize(snap, rules);
    const restoredRes = restored.query(geoQuery, { topK: 5 });
    expect(restoredRes.candidates[0]?.collectionKey).toBe("TINY0002");
  });

  it("detects near-duplicates by arXiv ID and title similarity", () => {
    const engine = new DualChannelBM25Engine();
    engine.buildSync(
      [
        makeItem({
          key: "EXIST001",
          title: "Hyperagents: Self-Referential Self-Improving Agents",
          abstractNote: "Recursive self-improvement framework.",
          url: "https://arxiv.org/abs/2601.09999",
          collectionKeys: ["ZERO0003"],
        }),
      ],
      collections,
      rules,
      { leafOnly: true },
    );

    const dup = makeItem({
      key: "NEWDUP01",
      title: "Hyperagents: Self-Referential Self-Improving Agents (v2)",
      abstractNote: "Updated arXiv version of Hyperagents.",
      url: "https://arxiv.org/pdf/2601.09999v2.pdf",
    });

    const res = engine.query(dup);
    expect(res.possibleDuplicate?.itemKey).toBe("EXIST001");
    expect(res.possibleDuplicate?.reason).toBe("arxiv");
  });
});

describe("LLM Sanitization & Decision Gate", () => {
  const colsMap = new Map<string, CollectionNode>([
    [
      "PARENT01",
      {
        id: 1,
        key: "PARENT01",
        name: "01-computing",
        parentKey: null,
        path: "01-computing",
        depth: 0,
        isLeaf: false,
        itemCount: 0,
        libraryID: 1,
      },
    ],
    [
      "LEAF0001",
      {
        id: 2,
        key: "LEAF0001",
        name: "agent-skills-and-workflows",
        parentKey: "PARENT01",
        path: "01-computing/agent-skills-and-workflows",
        depth: 1,
        isLeaf: true,
        itemCount: 25,
        libraryID: 1,
      },
    ],
    [
      "LEAF0002",
      {
        id: 3,
        key: "LEAF0002",
        name: "evaluation-and-benchmark-methods",
        parentKey: "PARENT01",
        path: "01-computing/evaluation-and-benchmark-methods",
        depth: 1,
        isLeaf: true,
        itemCount: 40,
        libraryID: 1,
      },
    ],
  ]);

  it("extracts fenced JSON and rejects hallucinated or non-leaf keys", () => {
    const raw = `Here is the classification:\n\`\`\`json\n{
      "primary": {"key": "LEAF0002", "reason": "Benchmark framework"},
      "secondary": [
        {"key": "PARENT01", "reason": "Invalid non-leaf"},
        {"key": "FAKE9999", "reason": "Hallucinated"},
        {"key": "LEAF0001", "reason": "Skill domain"}
      ],
      "confidence": 0.94,
      "needs_review": false,
      "suggested_tags": ["skill-eval"]
    }\n\`\`\``;
    const json = extractJsonObject(raw);
    const validLeafKeys = new Set(["LEAF0001", "LEAF0002"]);
    const rec = sanitizeLLMRecommendation(json, validLeafKeys, 3, raw);

    expect(rec.primary?.key).toBe("LEAF0002");
    expect(rec.secondary.map((s) => s.key)).toEqual(["LEAF0001"]);
    // Penalized because invalid keys were emitted
    expect(rec.needsReview).toBe(true);
    expect(rec.confidence).toBeLessThanOrEqual(0.72);
  });

  it("builds compact prompt with fallback directory for small trees", () => {
    const prompt = buildLLMPrompt({
      item: makeItem({ key: "X1", title: "SkillsBench", abstractNote: "Eval benchmark for agent skills." }),
      candidates: [
        {
          collectionKey: "LEAF0001",
          collectionName: "agent-skills-and-workflows",
          path: "01-computing/agent-skills-and-workflows",
          isLeaf: true,
          itemCount: 25,
          channelAScore: 5.2,
          channelARank: 1,
          channelBScore: 1.8,
          channelBRank: 1,
          rrfScore: 0.047,
          finalRank: 1,
          exemplars: [],
        },
      ],
      allTargetCollections: [colsMap.get("LEAF0001")!, colsMap.get("LEAF0002")!],
      rules: null,
      config: DEFAULT_CONFIG,
    });
    expect(prompt.includedFullDirectory).toBe(true);
    expect(prompt.user).toContain("[LEAF0002] evaluation-and-benchmark-methods");
  });

  it("enforces Tier 1 auto-file safety gates and protects manually filed items", () => {
    const bm25 = {
      candidates: [
        {
          collectionKey: "LEAF0002",
          collectionName: "evaluation-and-benchmark-methods",
          path: "01-computing/evaluation-and-benchmark-methods",
          isLeaf: true,
          itemCount: 40,
          channelAScore: 8,
          channelARank: 1,
          channelBScore: 2,
          channelBRank: 1,
          rrfScore: 0.0476,
          finalRank: 1,
          exemplars: [],
        },
      ],
      possibleDuplicate: null,
      queryTokenCount: 40,
      insufficientContent: false,
      elapsedMs: 5,
    };

    const goodLLM = {
      primary: { key: "LEAF0002", reason: "Eval framework" },
      secondary: [],
      confidence: 0.92,
      needsReview: false,
      suggestedTags: [],
    };

    // Unfiled item with high confidence & BM25 #1 consensus -> Tier 1 auto-filed
    const autoRes = evaluateRecommendation({
      item: makeItem({ key: "NEW1", title: "A Long Enough Paper Title For Testing", collectionKeys: [] }),
      bm25,
      llm: goodLLM,
      collectionsByKey: colsMap,
      config: DEFAULT_CONFIG,
      allowAutoFile: true,
    });
    expect(autoRes.tier).toBe("auto-filed");

    // Already filed in a leaf -> protected, downgraded to needs-review
    const protectedRes = evaluateRecommendation({
      item: makeItem({ key: "OLD1", title: "Already Filed Paper", collectionKeys: ["LEAF0001"] }),
      bm25,
      llm: goodLLM,
      collectionsByKey: colsMap,
      config: DEFAULT_CONFIG,
      allowAutoFile: true,
    });
    expect(protectedRes.tier).toBe("needs-review");

    // Offline BM25 fallback -> never auto-filed
    const offlineRes = evaluateRecommendation({
      item: makeItem({ key: "NEW2", title: "Offline Test Paper", collectionKeys: [] }),
      bm25,
      llm: null,
      collectionsByKey: colsMap,
      config: DEFAULT_CONFIG,
      allowAutoFile: true,
    });
    expect(offlineRes.tier).toBe("bm25-offline");
  });

  it("retries without response_format if provider returns 400 for json_object", async () => {
    let calls = 0;
    const mockRequester = async (opts: { body?: string }) => {
      calls++;
      if (calls === 1 && opts.body?.includes("response_format")) {
        return { status: 400, text: "Unsupported parameter: response_format json_object" };
      }
      return {
        status: 200,
        text: JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  primary: { key: "LEAF0001", reason: "Matches skills" },
                  secondary: [],
                  confidence: 0.9,
                  needs_review: false,
                  suggested_tags: [],
                }),
              },
            },
          ],
        }),
      };
    };

    const rec = await requestLLMRecommendation({
      requester: mockRequester,
      config: { ...DEFAULT_CONFIG, llmApiKey: "test-key" },
      prompt: {
        system: "sys",
        user: "usr",
        injectedRuleCount: 0,
        includedFullDirectory: false,
        includedValueRubric: false,
        closestItemKeys: [],
        estimatedTokens: 10,
      },
      validKeys: new Set(["LEAF0001", "LEAF0002"]),
    });

    expect(calls).toBe(2);
    expect(rec.primary?.key).toBe("LEAF0001");
    expect(rec.confidence).toBe(0.9);
  });

  it("strips trailing References section when building smart fulltext excerpt", () => {
    const intro = "Introduction: " + "A".repeat(2600);
    const conclusion = "\nConclusion: Our evaluation gate catches regressions.\n";
    const refs = "\nReferences\n" + "[1] Ref ".repeat(600);
    const excerpt = buildSmartFulltextExcerpt(intro + conclusion + refs, 1200);
    expect(excerpt).toContain("Introduction:");
    expect(excerpt).toContain("Conclusion:");
    expect(excerpt).not.toContain("[1] Ref [1] Ref");
  });

  it("imports framework logic & specs, isolates BM25 from exclusions, and supports Stage 1 cold-start & drift", () => {
    const base = createDefaultPromptProfile();
    const res = importMarkdownIntoProfile({
      profile: base,
      markdown: SAMPLE_TAXONOMY_MD,
      collections: [colsMap.get("LEAF0001")!, colsMap.get("LEAF0002")!],
      sourcePath: "sample-taxonomy.md",
    });

    expect(res.importedFramework).toBe(true);
    expect(res.profile.frameworkDesignLogic).toContain("职责正交");
    expect(res.importedDescriptions).toBeGreaterThanOrEqual(5);
    expect(res.importedRules).toBe(2);

    // Structured CollectionSpec with explicit admission & exclusion criteria
    res.profile.collectionSpecs["LEAF0001"] = {
      summary: "Modular SKILL.md engineering and skill routing",
      admissionCriteria: [
        "Core contribution is reusable task-level SKILL.md workflows or skill libraries",
      ],
      exclusionCriteria: [
        "Do not put low-level MCP protocol or GUI computer-use APIs here",
      ],
      keywords: ["SKILL.md", "SkillOS", "SkillRL"],
      anchorItems: [{ itemKey: "ANC1", title: "Skill Engineering", year: "2026" }],
      status: "verified",
      generatedAtItemCount: 10,
    };
    res.profile.collectionSpecs["LEAF0002"] = {
      summary: "Evaluation frameworks, benchmarks, and judge models",
      admissionCriteria: ["Establishes benchmark, judge model, or production eval gate"],
      exclusionCriteria: [],
      keywords: ["benchmark", "eval", "judge"],
      anchorItems: [],
      status: "verified",
      generatedAtItemCount: 40,
    };
    res.profile.descriptionInjectionMode = "all-targets";

    // CRITICAL: BM25 positive text must include summary/admission/keywords, NEVER exclusion text!
    const ruleSet = promptProfileToRuleSet(res.profile, [
      colsMap.get("LEAF0001")!,
      colsMap.get("LEAF0002")!,
    ]);
    expect(ruleSet.descriptionsByKey["LEAF0001"]).toContain("SKILL.md");
    expect(ruleSet.descriptionsByKey["LEAF0001"]).not.toContain("MCP protocol");

    // LLM User Prompt MUST include BOTH Admit if and Exclude if + Anchor papers
    const compiled = buildLLMPrompt({
      item: makeItem({ key: "T1", title: "SkillOS Benchmark", abstractNote: "Evaluating skill routing." }),
      candidates: [
        {
          collectionKey: "LEAF0001",
          collectionName: "agent-skills-and-workflows",
          path: "01-computing/agent-skills-and-workflows",
          isLeaf: true,
          itemCount: 25,
          channelAScore: 5,
          channelARank: 1,
          channelBScore: 2,
          channelBRank: 1,
          rrfScore: 0.05,
          finalRank: 1,
          exemplars: [],
        },
      ],
      allTargetCollections: [colsMap.get("LEAF0001")!, colsMap.get("LEAF0002")!],
      rules: ruleSet,
      promptProfile: res.profile,
      config: DEFAULT_CONFIG,
    });

    expect(compiled.system).toContain("职责正交");
    expect(compiled.user).toContain("Admit if:");
    expect(compiled.user).toContain("Exclude if: Do not put low-level MCP");
    expect(compiled.user).toContain("Anchor papers:");
    expect(compiled.user).toContain("Evaluation frameworks, benchmarks, and judge models");
    expect(compiled.estimatedTokens).toBeGreaterThan(100);

    // Drift detection triggers when item count grew from 10 -> 25 (>= +10 and >= +50%)
    expect(isCollectionSpecDrifted(res.profile.collectionSpecs["LEAF0001"], 25)).toBe(true);
    expect(isCollectionSpecDrifted(res.profile.collectionSpecs["LEAF0002"], 42)).toBe(false);

    // Offline cold-start & AI cold-start JSON parsing
    const offlineSpec = buildOfflineColdStartSpec({
      collection: colsMap.get("LEAF0001")!,
      topCentroidTerms: ["skill", "workflow", "routing", "procedural"],
      anchorItems: [{ itemKey: "A1", title: "SkillOS", year: "2026" }],
      siblingNames: ["tool-use-and-environment-interaction"],
    });
    expect(offlineSpec.status).toBe("ai-draft");
    expect(offlineSpec.admissionCriteria.length).toBeGreaterThan(0);
    expect(offlineSpec.exclusionCriteria[0]).toContain("tool-use-and-environment-interaction");

    const parsedAiSpec = parseColdStartSpecJson(
      {
        summary: "AI drafted summary",
        admission_criteria: ["Rule A", "Rule B"],
        exclusion_criteria: ["Not X"],
        keywords: ["k1", "k2"],
      },
      { itemCount: 25, anchorItems: [] },
    );
    expect(parsedAiSpec.admissionCriteria).toEqual(["Rule A", "Rule B"]);
    expect(parsedAiSpec.exclusionCriteria).toEqual(["Not X"]);

    // Legacy v0.2 collectionMetas automatic migration
    const migrated = normalizePromptProfile({
      version: 1,
      collectionMetas: {
        LEAF0001: {
          description: "Legacy desc",
          keywords: "a, b",
          exclusions: "No X; No Y",
        },
      },
    });
    expect(migrated.collectionSpecs["LEAF0001"]?.summary).toBe("Legacy desc");
    expect(migrated.collectionSpecs["LEAF0001"]?.keywords).toEqual(["a", "b"]);
    expect(migrated.collectionSpecs["LEAF0001"]?.exclusionCriteria).toEqual(["No X", "No Y"]);
  });

  it("merges concurrent multi-machine edits per-collection (LWW) and round-trips Sync Note HTML safely", () => {
    const emptyFreshLocal = createDefaultPromptProfile();
    const remote = createDefaultPromptProfile();
    remote.updatedAt = "2026-12-20T10:00:00.000Z";
    remote.collectionSpecs["LEAF0001"] = {
      summary: "Remote skills spec",
      admissionCriteria: ["Rule R1"],
      exclusionCriteria: ["Not MCP"],
      keywords: ["skill"],
      anchorItems: [],
      status: "verified",
      updatedAt: "2026-12-20T10:00:00.000Z",
    };

    // 1) Fresh machine (empty local with newer timestamp) must adopt populated remote
    const hydrated = mergePromptProfiles(emptyFreshLocal, remote);
    expect(hydrated.changedLocal).toBe(true);
    expect(hydrated.changedRemote).toBe(false);
    expect(hydrated.merged.collectionSpecs["LEAF0001"]?.summary).toBe("Remote skills spec");

    // 2) Concurrent edits on different collections: Machine A edits LEAF0001, Machine B edits LEAF0002
    const machineA = JSON.parse(JSON.stringify(remote));
    machineA.updatedAt = "2026-12-23T15:00:00.000Z";
    machineA.collectionSpecs["LEAF0001"].summary = "Updated on Machine A";
    machineA.collectionSpecs["LEAF0001"].updatedAt = "2026-12-23T15:00:00.000Z";

    const machineB = JSON.parse(JSON.stringify(remote));
    machineB.updatedAt = "2026-12-23T15:05:00.000Z";
    machineB.collectionSpecs["LEAF0002"] = {
      summary: "Added on Machine B",
      admissionCriteria: ["Eval rule"],
      exclusionCriteria: [],
      keywords: ["eval"],
      anchorItems: [],
      status: "verified",
      updatedAt: "2026-12-23T15:05:00.000Z",
    };

    const merged = mergePromptProfiles(machineA, machineB);
    expect(merged.changedLocal).toBe(true);
    expect(merged.changedRemote).toBe(true);
    expect(merged.merged.collectionSpecs["LEAF0001"]?.summary).toBe("Updated on Machine A");
    expect(merged.merged.collectionSpecs["LEAF0002"]?.summary).toBe("Added on Machine B");

    // 3) Sync Note HTML encode/decode round-trip (including < > & characters & 61-collection payload size)
    const largeProfile = createDefaultPromptProfile();
    largeProfile.frameworkDesignLogic = "Framework <A & B> orthogonality rules";
    largeProfile.disambiguationRules = [
      {
        id: "rule-1",
        title: "A vs B",
        askFirst: "Does it contribute <X & Y>?",
        criteria: "If <X & Y>, choose A",
        mentionedKeys: ["COL00001", "COL00002"],
        mentionedNames: ["topic-a", "topic-b"],
      },
    ];
    for (let i = 1; i <= 61; i++) {
      const k = `COL${String(i).padStart(5, "0")}`;
      largeProfile.collectionSpecs[k] = {
        summary: `Collection ${i} summary covering <topic & method> with bilingual terms 评测与归属。`,
        admissionCriteria: [`Core contribution matches topic ${i}`, `Survey or benchmark for topic ${i}`],
        exclusionCriteria: [`Exclude purely tangential mentions of topic ${i}`],
        keywords: [`topic-${i}`, `method-${i}`, `benchmark-${i}`],
        anchorItems: [{ itemKey: `ITEM${i}`, title: `Anchor Paper <${i}>`, year: "2026" }],
        status: "verified",
        updatedAt: "2026-12-23T15:10:00.000Z",
      };
    }
    const html = encodeSyncNoteHtml({
      format: "zotero-smart-collections-sync",
      version: 1,
      syncedAt: "2026-12-23T15:15:00.000Z",
      profile: largeProfile,
    });
    expect(html.length).toBeLessThan(150000);
    const decoded = decodeSyncNoteHtml(html);
    expect(decoded).not.toBeNull();
    expect(Object.keys(decoded!.profile.collectionSpecs).length).toBe(61);
    expect(decoded!.profile.frameworkDesignLogic).toBe("Framework <A & B> orthogonality rules");
    expect(decoded!.profile.disambiguationRules.length).toBe(1);
  });

  it("isolates Stage-2 value_hint from filing neighbors, formats value tags, and syncs valueRubric via LWW", () => {
    const profile = createDefaultPromptProfile();
    profile.valueRubric = {
      ...createDefaultValueRubric(),
      highValueSignals: ["能够改写默认判断的机制性理解"],
      lowValueSignals: ["仅有口号或无因果解释的清单"],
      updatedAt: "2026-12-26T12:00:00.000Z",
    };

    const cols: CollectionNode[] = [
      {
        id: 2,
        key: "LEAF0001",
        name: "agent-memory",
        parentKey: null,
        path: "agent-memory",
        depth: 0,
        isLeaf: true,
        itemCount: 30,
        libraryID: 1,
      },
    ];

    const prompt = buildLLMPrompt({
      item: makeItem({
        key: "__FREE_TEXT__",
        title: "Frozen Experience Memory for Autonomous Exploration",
        abstractNote:
          "Separating broad exploration from frozen memory evaluation prevents bad verification from polluting downstream inference.",
      }),
      candidates: [
        {
          collectionKey: "LEAF0001",
          collectionName: "agent-memory",
          path: "agent-memory",
          isLeaf: true,
          itemCount: 30,
          channelAScore: 10,
          channelARank: 1,
          channelBScore: 9,
          channelBRank: 1,
          rrfScore: 0.03,
          finalRank: 1,
          exemplars: [
            { itemKey: "EXIST888", title: "LongMemEval Memory Framework", year: "2025", score: 12.4 },
          ],
        },
      ],
      allTargetCollections: cols,
      rules: promptProfileToRuleSet(profile, cols),
      promptProfile: profile,
      config: { ...DEFAULT_CONFIG, enableValueAssessment: true },
    });

    expect(prompt.includedValueRubric).toBe(true);
    expect(prompt.system).toContain("value_hint");
    expect(prompt.system).toContain("不得据此断言价值、重复或被替代");
    expect(prompt.user).toContain("Value Hint Target Segments");
    expect(prompt.targetEvidence).toBeDefined();

    // Valid Stage-2 response with v2 value_hint passes verbatim quote verification
    const parsed = extractJsonObject(`{
      "primary": {"key": "LEAF0001", "reason": "Matches agent memory"},
      "secondary": [],
      "confidence": 0.91,
      "needs_review": false,
      "suggested_tags": [],
      "value_hint": {
        "source": {
          "genre": "research",
          "origin": "primary",
          "basis": {
            "text": "标题与摘要表明为针对自主探索记忆机制的原创研究",
            "refs": [{"id": "abs_01", "quote": "Separating broad exploration from frozen memory evaluation"}]
          }
        },
        "lesson": {
          "text": "作者提出将探索期记忆构建与推理期冻结分离，可避免验证失误污染下游执行",
          "refs": [{"id": "abs_01", "quote": "prevents bad verification from polluting downstream inference"}]
        },
        "question": "探索期验证器如何区分形式产物生成与业务目标真正完成？"
      }
    }`);
    const sanitized = sanitizeLLMRecommendation(
      parsed,
      new Set(["LEAF0001"]),
      3,
      undefined,
      prompt.targetEvidence,
    );
    expect(sanitized.primary?.key).toBe("LEAF0001");
    expect(sanitized.valueHint?.source.origin).toBe("primary");
    expect(sanitized.valueHint?.lesson?.text).toContain("冻结分离");

    // Malformed value_hint is isolated without breaking valid collection recommendation
    const badHintParsed = extractJsonObject(`{
      "primary": {"key": "LEAF0001", "reason": "Matches agent memory"},
      "secondary": [],
      "confidence": 0.9,
      "needs_review": false,
      "suggested_tags": [],
      "value_hint": {"tier": "S", "score": 99}
    }`);
    const sanitizedBadHint = sanitizeLLMRecommendation(
      badHintParsed,
      new Set(["LEAF0001"]),
      3,
      undefined,
      prompt.targetEvidence,
    );
    expect(sanitizedBadHint.primary?.key).toBe("LEAF0001");
    expect(sanitizedBadHint.valueHint).toBeUndefined();

    // Legacy parser strict fixes: rejects "Banana", enforces empty whitelist, aligns tier/score
    expect(
      parseValueAssessmentObject({ tier: "Banana", score: 97, compared_keys: ["FAKE"] }, new Set()),
    ).toBeUndefined();
    const fixedLegacy = parseValueAssessmentObject(
      { tier: "B", score: 97, verdict: "test", compared_keys: ["FAKE"] },
      new Set(),
    );
    expect(fixedLegacy?.score).toBe(67);
    expect(fixedLegacy?.comparedItemKeys).toEqual([]);

    // Value tag formatting & parsing
    const tagS = formatValueTag("S", "val/");
    expect(tagS).toBe("val/S-必精读");
    expect(isValueTag(tagS, "val/")).toBe(true);
    expect(isValueTag("agent-memory", "val/")).toBe(false);
    expect(parseValueTierFromTags(["agent", "val/A-值得速览"], "val/")).toBe("A");

    // ValueRubric LWW sync merge & Sync Note HTML round-trip
    const localOld = createDefaultPromptProfile();
    localOld.valueRubric = {
      ...createDefaultValueRubric(),
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    const merged = mergePromptProfiles(localOld, profile);
    expect(merged.changedLocal).toBe(true);
    expect(merged.merged.valueRubric?.highValueSignals).toEqual([
      "能够改写默认判断的机制性理解",
    ]);

    const syncHtml = encodeSyncNoteHtml({
      format: "zotero-smart-collections-sync",
      version: 1,
      syncedAt: "2026-12-26T12:05:00.000Z",
      profile,
    });
    const roundTrip = decodeSyncNoteHtml(syncHtml);
    expect(roundTrip?.profile.valueRubric?.highValueSignals).toEqual([
      "能够改写默认判断的机制性理解",
    ]);
  });

  it("extracts clean HTML past >120KB CSS dumps, recognizes arXiv /abs/ pages, and preserves post-Reference Appendices", () => {
    // 1) Regression for 120KB CSS leak: huge <style> before real article text MUST be completely stripped
    const hugeCss = "a{color:red;margin:0;padding:0;}".repeat(5000); // ~160KB of CSS
    const htmlWithHugeCss = `<html><head><style>${hugeCss}</style></head><body><article><h2>3.2 Method</h2><p>Curriculum, Actor, and Verifier separate exploration from frozen memory evaluation.</p></article></body></html>`;
    const parsed = extractCleanHtmlDocument(htmlWithHugeCss);
    expect(parsed.text).toContain("Curriculum, Actor, and Verifier");
    expect(parsed.text).not.toContain("a{color:red");

    // 2) arXiv /abs/ page must be classified as abstract-only, never treated as full body
    const arxivAbsHtml = `<html><head><title>[2609.15364] RSIAgent</title></head><body><blockquote class="abstract">Abstract: We study autonomous exploration for recursive self-improvement.</blockquote></body></html>`;
    const parsedAbs = extractCleanHtmlDocument(arxivAbsHtml, "https://arxiv.org/abs/2609.15364");
    expect(parsedAbs.isAbstractOnlyPage).toBe(true);
    expect(parsedAbs.text).toContain("autonomous exploration");

    // 3) Contamination detector catches raw CSS dumps without false-positiving clean prose
    const rawCssDump = "div.card{display:flex;color:#fff;margin:4px;}".repeat(40);
    const checkCss = inspectTextContamination(rawCssDump);
    expect(checkCss.clean).toBe(false);
    expect(checkCss.issues).toContain("css");

    // 4) Section-aware evidence drops References but PRESERVES Appendix sections!
    const ev = buildStructuredValueEvidence({
      title: "RSIAgent",
      itemType: "preprint",
      creators: ["Author A"],
      publicationTitle: "arXiv",
      date: "2026",
      abstractNote: "We study autonomous exploration with frozen memory.",
      bodySections: [
        { locator: "1. Introduction", text: "Introduction text discussing exploration bottlenecks. ".repeat(15) },
        { locator: "3.2 Method", text: "Curriculum and Verifier agents separate exploration and frozen evaluation. ".repeat(20) },
        { locator: "References", text: "[1] Someone 2024. [2] Someone else 2025. ".repeat(30) },
        { locator: "Appendix A. Ablation Protocol", text: "Four OSWorld tasks were selected from prior improved exploration logs. ".repeat(15) },
      ],
      issues: [],
    });
    expect(ev.coverage).toBe("sufficient");
    const locs = ev.segments.map((s) => s.locator);
    expect(locs).not.toContain("References");
    expect(locs.some((l) => l.includes("Appendix A"))).toBe(true);
  });

  it("enforces deterministic 5-axis grading, monotonicity, verbatim quote verification, and primary-over-retelling priority", () => {
    // 1) Exhaustive check across all 5^5 = 3,125 axis combinations: bounds & monotonicity
    const levels: ValueLevel[] = [1, 2, 3, 4, 5];
    for (const g of levels) {
      for (const m of levels) {
        for (const w of levels) {
          for (const t of levels) {
            for (const d of levels) {
              const r = gradeIntrinsicValue("sufficient", {
                gain: g,
                mechanism: m,
                warrant: w,
                transfer: t,
                density: d,
              });
              expect(r.state).toBe("rated");
              if (r.state === "rated") {
                expect(r.score).toBeGreaterThanOrEqual(0);
                expect(r.score).toBeLessThanOrEqual(100);
                if (w === 1) expect(r.score).toBeLessThanOrEqual(44);
                if (w === 2) expect(r.score).toBeLessThanOrEqual(67);
                if (r.tier === "S") {
                  expect(g).toBeGreaterThanOrEqual(4);
                  expect(t).toBeGreaterThanOrEqual(4);
                  expect(w).toBeGreaterThanOrEqual(4);
                  expect(m).toBeGreaterThanOrEqual(3);
                }
              }
            }
          }
        }
      }
    }

    // 2) Reference anchor scores match v2 design
    const rsiRef = gradeIntrinsicValue("sufficient", { gain: 4, mechanism: 5, warrant: 3, transfer: 4, density: 4 });
    expect(rsiRef.state === "rated" && `${rsiRef.tier} ${rsiRef.score}`).toBe("A 75");

    const sreRef = gradeIntrinsicValue("sufficient", { gain: 5, mechanism: 4, warrant: 4, transfer: 5, density: 4 });
    expect(sreRef.state === "rated" && `${sreRef.tier} ${sreRef.score}`).toBe("S 88");

    const weakSupport = gradeIntrinsicValue("sufficient", { gain: 5, mechanism: 5, warrant: 2, transfer: 5, density: 5 });
    expect(weakSupport.state === "rated" && `${weakSupport.tier} ${weakSupport.score}`).toBe("B 67");

    // 3) Insufficient coverage MUST produce honest pending state (never fake low score)
    const absOnly = gradeIntrinsicValue("abstract", { gain: null, mechanism: null, warrant: null, transfer: null, density: null });
    expect(absOnly.state).toBe("pending");

    // 4) Standalone v2 prompt enforces strict isolation & verbatim quote validation
    const ev: ValueEvidence = {
      coverage: "sufficient",
      issues: [],
      segments: [
        { id: "meta_01", kind: "meta", locator: "Metadata", text: "Title: RSIAgent\nType: preprint" },
        { id: "abs_01", kind: "abstract", locator: "Abstract", text: "We propose broad-then-deep exploration with frozen memory." },
        {
          id: "body_01",
          kind: "body",
          locator: "§3.2 Exploration & Frozen Memory",
          text: "Curriculum Agent runs broad exploration before deep focus. Verifier may confirm artifact creation without verifying task completion, polluting memory.",
        },
      ],
    };
    const v2Prompt = buildStandaloneValuePromptV2({ title: "RSIAgent", itemType: "preprint", evidence: ev });
    expect(v2Prompt.system).not.toContain("Closest Existing Papers");
    expect(v2Prompt.user).toContain("body_01");

    // Rejects fabricated quote & computed tier/score fields
    expect(() =>
      parseValueAuditStrict({ tier: "A", score: 75, source: { genre: "research", origin: "primary", basis: null } }),
    ).toThrow(/computed fields/);

    const fabricatedAudit: ValueAudit = {
      source: { genre: "research", origin: "primary", basis: { text: "arXiv 原创研究", refs: [{ id: "meta_01", quote: "Title: RSIAgent" }] } },
      lesson: { text: "区分产物生成与任务完成验证", refs: [{ id: "body_01", quote: "fabricated text not in segment" }] },
      question: null,
      marks: { gain: null, mechanism: null, warrant: null, transfer: null, density: null },
      limitation: null,
    };
    expect(() => finalizeValueAudit(fabricatedAudit, ev)).toThrow(/unsupported quote/);

    // 5) Reading decision iron law: primary source NEVER demoted by retellings; retelling jumps to primary
    const retellingDecision = deriveReadingDecision({
      snapshot: null,
      relation: {
        scope: "library:1",
        scannedAt: "2026-12-26T16:00:00Z",
        indexVersion: "v1",
        search: "complete_id",
        uniqueInScope: false,
        edges: [
          {
            to: { libraryID: 1, itemKey: "ORIG0001", title: "RSIAgent Original Paper", year: "2026" },
            claim: "对方为原始论文",
            reason: "引用 arXiv:2609.15364",
            locators: ["Content", "arXiv ID"],
            kind: "redundant_retelling",
            check: "id_verified",
          },
        ],
      },
    });
    expect(retellingDecision.action).toBe("inspect_original");
    expect(retellingDecision.preferredItem?.itemKey).toBe("ORIG0001");
  });

  it("filters TOC page lines and repeated chart legends (e.g. '4 Neon') and chunks/searches long documents cleanly", () => {
    const noisyReport = [
      "MiniMax-M4: Scaling Model Intelligence Under Compute Constraints",
      "4 Neon",
      "Gemini",
      "4 Neon",
      "Gemini",
      "4 Neon",
      "Gemini",
      "1 Introduction 3",
      "2 Architecture 4",
      "2.1 MiniMax Sparse Attention 2 (MSA2) . . . . . . . . . . . . . 4",
      "3 General Infrastructures 11",
      "7 Conclusion, Limitations, and Future Directions 64",
      "Appendix 75",
      "1. Introduction",
      "We introduce MiniMax-M4 with 2.74T total parameters and 66B active parameters. ".repeat(120),
      "2.1. MiniMax Sparse Attention 2 (MSA2)",
      "MSA2 applies hierarchical sparse block selection across all attention layers to cut KV bandwidth. ".repeat(140),
      "3.1. System Design for MSA2",
      "Selecting fewer tokens does not necessarily make sparse attention fast without fused kernel scheduling and MFlashKV SSD offloading. ".repeat(150),
      "6.3. Multi-Teacher On-Policy Distillation",
      "Staged horizon expansion prevents distribution drift during online multi-teacher RL distillation. ".repeat(140),
      "References",
      "Some Ref 2025. ".repeat(80),
      "Appendix A. Ablation Tables",
      "Table 12 reports controlled ablation of MFlashKV latency under 1M context and 64 concurrency. ".repeat(80),
    ].join("\n");

    const sections = filterNonReferenceSections(splitPlainTextIntoSections(noisyReport));
    const locs = sections.map((s) => s.locator);

    // Must NOT include chart legend "4 Neon" or TOC lines ("2 Architecture 4", "Appendix 75") or References
    expect(locs).not.toContain("4 Neon");
    expect(locs.some((l) => /Architecture 4$/.test(l))).toBe(false);
    expect(locs.some((l) => /Appendix 75$/.test(l))).toBe(false);
    expect(locs).not.toContain("References");

    // Must include real technical sections + post-Reference Appendix
    expect(locs.some((l) => l.includes("2.1. MiniMax Sparse Attention 2"))).toBe(true);
    expect(locs.some((l) => l.includes("3.1. System Design for MSA2"))).toBe(true);
    expect(locs.some((l) => l.includes("Appendix A"))).toBe(true);

    // Long document pipeline trigger, semantic chunking, and full-document search
    expect(shouldUseLongDocPipeline(sections)).toBe(true);
    const { chunks, bodySegments } = buildSemanticChunks(sections, 4, 6000);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(bodySegments.length).toBeGreaterThanOrEqual(4);

    const hits = searchFullSections(sections, "MFlashKV latency", 3, 600);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]!.locator).toContain("Appendix A");
  });

  it("normalizes typographic/PDF quote variants, auto-relocates cross-segment quotes, preserves anti-fabrication floor, and passes repair context", async () => {
    // 1) Typographic punctuation, decorative quotes, ligatures, PDF line-wrap hyphens, glued italic words, CJK-ASCII gaps
    expect(
      segmentContainsQuote(
        "结论：我们采用“分层稀疏”策略—可将延迟降低 30%（在 Qwen3-0.6B 上验证）。",
        '结论: 我们采用"分层稀疏"策略-可将延迟降低30%(在Qwen3-0.6B上验证)',
      ),
    ).toBe(true);
    expect(
      segmentContainsQuote(
        "A Gödel Machine searches for ways thatprovablyimprove itself via ﬁne-grained self-\nimprovement.",
        '“A Godel Machine searches for ways that provably improve itself via fine-grained self-improvement”',
      ),
    ).toBe(true);
    expect(
      segmentContainsQuote(
        "We verify the live file against the recorded MD5 and damaged coordinates.",
        "...verify the live file against the recorded MD5...",
      ),
    ).toBe(true);
    // Internal ellipsis: both fragments must exist in order
    expect(
      segmentContainsQuote(
        "The curriculum agent runs broad exploration before deep focus, while the verifier checks task completion.",
        "curriculum agent runs broad exploration ... verifier checks task completion",
      ),
    ).toBe(true);
    expect(
      segmentContainsQuote(
        "The curriculum agent runs broad exploration before deep focus, while the verifier checks task completion.",
        "verifier checks task completion ... curriculum agent runs broad exploration",
      ),
    ).toBe(false);

    // Negative: fabricated / paraphrased quotes MUST still fail
    expect(
      segmentContainsQuote(
        "The model uses a cosine similarity decision head of 0.53M parameters.",
        "The model achieves 99% accuracy across all unseen domains without training.",
      ),
    ).toBe(false);
    expect(
      segmentContainsQuote(
        "Short segment text here.",
        "totally different words",
      ),
    ).toBe(false);

    // 2) Cross-segment auto-relocation when LLM mislabels body_01 vs body_02, while still blocking meta_01 for body needs
    const ev: ValueEvidence = {
      coverage: "sufficient",
      issues: [],
      segments: [
        { id: "meta_01", kind: "meta", locator: "Metadata", text: "Title: Darwin Godel Machine\nVenue: ICLR 2026" },
        { id: "body_01", kind: "body", locator: "1. Intro", text: "Fixed architectures cannot autonomously improve themselves across coding tasks." },
        { id: "body_02", kind: "body", locator: "2. 任何第三方开源插件，装之前花 2 分钟打开它的 plugin.json、SKILL.md 和 install.sh 扫一眼", text: "The DGM relaxes theoretical proofs and instead requires empirical evidence from benchmark evaluations." },
      ],
    };

    const crossSegAudit: ValueAudit = {
      source: {
        genre: "research",
        origin: "primary",
        basis: { text: "ICLR 2026 原创论文", refs: [{ id: "meta_01", quote: "Venue: ICLR 2026" }] },
      },
      lesson: {
        text: "以基准实证替代形式化证明",
        // Deliberately cites body_01 even though the quote lives in body_02!
        refs: [{ id: "body_01", quote: "requires empirical evidence from benchmark evaluations" }],
      },
      question: "实证归档是否会过拟合基准测试？",
      marks: {
        gain: { level: 3, why: "有增量价值", refs: [{ id: "body_02", quote: "任何第三方开源插件，装之前花 2 分钟打开它的 plugin.json、SKILL.md 和 install.sh 扫一眼" }] },
        mechanism: { level: 3, why: "给出归档迭代机制", refs: [{ id: "body_01", quote: "Fixed architectures cannot autonomously improve themselves" }] },
        warrant: { level: 3, why: "有基准评测", refs: [{ id: "body_01", quote: "requires empirical evidence from benchmark evaluations" }] },
        transfer: { level: 3, why: "可迁移到代码 Agent", refs: [{ id: "body_01", quote: "across coding tasks" }] },
        density: { level: 3, why: "信息密度尚可", refs: [{ id: "body_02", quote: "The DGM relaxes theoretical proofs" }] },
      },
      limitation: {
        text: "仅验证了代码基准",
        refs: [{ id: "body_01", quote: "across coding tasks" }],
      },
    };

    const graded = finalizeValueAudit(crossSegAudit, ev, { requireTwoQuotesForHighMarks: false });
    expect(graded.state).toBe("rated");
    // Verify r.id was relocated to real matching segment body_02
    expect(crossSegAudit.lesson?.refs[0]?.id).toBe("body_02");
    expect(crossSegAudit.marks.warrant?.refs[0]?.id).toBe("body_02");

    // Negative: misattributed metadata quote for body-only limitation MUST still fail (cannot relocate to meta_01)
    const metaOnlyLimit: ValueAudit = {
      ...crossSegAudit,
      limitation: { text: "仅引用元数据", refs: [{ id: "body_01", quote: "Title: Darwin Godel Machine" }] },
    };
    expect(() => finalizeValueAudit(metaOnlyLimit, ev, { requireTwoQuotesForHighMarks: false })).toThrow(
      /unsupported quote for segment body_01: "Title: Darwin Godel Machine"/,
    );

    // 3) Single-pass repair loop MUST include prior assistant response + exact failed quote preview in follow-up user turn
    let calls = 0;
    let secondTurnMessages: Array<{ role: string; content: string }> = [];
    const mockRequester = async (opts: { body?: string }) => {
      calls++;
      const parsedBody = JSON.parse(opts.body ?? "{}");
      if (calls === 1) {
        const bad = {
          ...crossSegAudit,
          lesson: { text: "自造引文测试", refs: [{ id: "body_01", quote: "completely fabricated quote here" }] },
        };
        return {
          status: 200,
          text: JSON.stringify({ choices: [{ message: { content: JSON.stringify(bad) } }] }),
        };
      }
      secondTurnMessages = parsedBody.messages;
      return {
        status: 200,
        text: JSON.stringify({ choices: [{ message: { content: JSON.stringify(crossSegAudit) } }] }),
      };
    };

    const repaired = await requestStandaloneValueAuditV2({
      requester: mockRequester,
      config: { ...DEFAULT_CONFIG, llmApiKey: "test-key" },
      target: { title: "Darwin Godel Machine", itemType: "preprint", evidence: ev },
    });

    expect(calls).toBe(2);
    expect(repaired.result.state).toBe("rated");
    expect(secondTurnMessages.some((m) => m.role === "assistant" && m.content.includes("completely fabricated quote here"))).toBe(true);
    expect(
      secondTurnMessages.some(
        (m) => m.role === "user" && m.content.includes('unsupported quote for segment body_01: "completely fabricated quote here"'),
      ),
    ).toBe(true);
  });
});
