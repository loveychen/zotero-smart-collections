import { describe, expect, it } from "vitest";
import { DualChannelBM25Engine } from "../src/core/bm25-engine.ts";
import { evaluateRecommendation } from "../src/core/decision-gate.ts";
import {
  buildLLMPrompt,
  extractJsonObject,
  requestLLMRecommendation,
  sanitizeLLMRecommendation,
} from "../src/core/llm-client.ts";
import { buildSmartFulltextExcerpt } from "../src/zotero/extractor.ts";
import {
  buildOfflineColdStartSpec,
  createDefaultPromptProfile,
  importMarkdownIntoProfile,
  isCollectionSpecDrifted,
  normalizePromptProfile,
  parseColdStartSpecJson,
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
});
