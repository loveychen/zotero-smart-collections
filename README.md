# Zotero Smart Collections

[![Zotero 中文社区 · 已收录](https://zotero-chinese.com/badges/listed.svg)](https://zotero-chinese.com/plugins/)
[![Zotero Add-on Market](https://img.shields.io/badge/Zotero-Add--on%20Market-4072E5?logo=zotero&logoColor=white)](https://github.com/syt2/zotero-addons)
[![Release](https://img.shields.io/github/v/release/loveychen/zotero-smart-collections?logo=github)](https://github.com/loveychen/zotero-smart-collections/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/loveychen/zotero-smart-collections/total?logo=github)](https://github.com/loveychen/zotero-smart-collections/releases)
[![Zotero 8–11](https://img.shields.io/badge/Zotero-8%E2%80%9311-CC2936?logo=zotero&logoColor=white)](https://www.zotero.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

基于 **两阶段智能分组架构（第一步 Collection 信息维护 → 第二步 Item 归属划分）** 的 Zotero 10/11 插件，融合零外部依赖中英双语双通道 BM25 与 OpenAI-compatible LLM。

## 两阶段核心能力

### 第一步：Collection 信息维护与冷启动治理（Governance Layer）
- **结构化目录档案（`CollectionSpec`）**：为每个 Collection 维护 **核心定义（Summary）**、**显式准入规则（Admission Criteria）**、**排除规则（Exclusion Criteria）**、**检索关键词（Keywords）** 与 **中心标杆文献（Anchor Papers）**。
- **双模式一键冷启动**：
  - **AI 冷启动**：自动提取本目录本地 TF-IDF 特征词、代表文献样本、同级兄弟目录与全局框架设计逻辑，一键生成单个或全库空白目录的描述与准入/排除规则（标记为 `AI 草稿待审`，审阅后标记 `已确认 Verified`）。
  - **本地 BM25 离线冷启动**：无 API Key 也能基于本地 TF-IDF 特征词与中心标杆文献一键生成初始档案。
- **右侧栏原位实时维护 + 全链路入口**：
  - **左侧点选即编辑**：在 Zotero 左侧点击任意 Collection（未选中单篇文献时），右侧原本空白的 `N items in this view` 区域直接变为**实时 Collection 档案面板**，原位查看/编辑核心定义、准入规则、排除规则、关键词、BM25 特征词（点击 `+` 追加）与可跳转标杆文献，并支持一键「AI 自动生成」「BM25 离线预填」「保存并确认 (Verified)」「整理此目录文献」。
  - 同时支持在左侧 **Collection 树右键** 维护或冷启动当前目录；新建目录时自动提醒冷启动；目录文献显著增长时自动标记「待刷新」。
  - 完整 5 标签页管理中心支持全局 **Collection 框架设计逻辑**、**System Prompt 模板**、**易混淆边界规则**、**个人学习价值标尺（S/A/B/C）**、**实时 Prompt 预览**，以及 Markdown（如 `collection-taxonomy.md`）与 JSON 的导入导出。

### 第二步：Item → Collection 归属划分 + 学习价值评估 v2（Classification & Learning Value v2）
- **第一性原理学习价值评估 v2（五层解耦 · 确定性算分 · 严控幻觉）**：
  - **严格输入隔离与独立存储**：分类请求仅做低成本首遍 `value_hint` 筛选；独立深评绝不喂入库内近邻、旧标签或个人笔记，结果持久化在独立的 `value-v2/<libraryID>/<itemKey>.json` 中，重新分类永不覆盖深评；
  - **五维原子标尺 + 程序确定性算分**：模型只提交带原文逐字短引（`quote` 严格子串核验）的五维原子判断（`认知增益 25% / 机制解释 20% / 论证支撑 20% / 迁移能力 25% / 有效密度 10%`），由程序按必要条件门控精确计算 `0–100` 与 `S / A / B / C`；证据不足诚实保留 `◌ 待核` 且绝不覆盖用户已有手工标签；
  - **一手压制二手 & 干净证据提取**：HTML/arXiv 提取器先完整清洗 DOM/样式噪声再分章节采样（自动过滤参考文献并保留关键附录）；库内关系独立核验，`同一技术主张，一手源头永远优先于纯转述`；
  - **渐进披露高质感卡片**：右侧栏与批量弹窗展示五维刻度条、信源与证据胶囊，原文逐字依据与库内关联材料收纳于原生 `<details>` 抽屉，且将「模型评估」与「我的标记 (`val/S~C`)」严格分列。
- **自由文本归属与价值快查（Quick Triage）**：
  - 无需先入库！从顶部「工具」菜单、右键菜单、右侧栏或管理中心一键打开快查弹窗，粘贴任意论文摘要、推文、技术段落或想法，**~15ms 本地 BM25 瞬时路由候选目录 + 查重库内最相似已有文献**，一键触发 **LLM 精准归属 + 学习价值研判**，满意后可直接定位目标目录或一键存为新条目并归入目录与打标。
- **正向/负向规则精准隔离**：BM25 通道 A 只注入正向信号（核心定义 + 准入规则 + 关键词），彻底剥离排除规则避免词袋反向污染；LLM 则同时核验 `Admit if` 与 `Exclude if` 准入排除条款。
- **双通道零依赖中英 BM25**：通道 A（定长 Top-120 TF-IDF 目录宏观画像，抗 300× 类目不平衡）+ 通道 B（历史文献 BM25F + Top-3 温和阻尼去偏 kNN），毫秒级召回并输出可跳转的相似历史文献与疑似重复告警。
- **右侧栏选中 Item 即时推荐与增删工作台**：点选任意文献后 **10ms 自动展示本地 BM25 实时预览**，清晰区分 **「当前已添加」**（标明 `推荐命中` / `⚠ 非叶滞留`，支持一键 `× 移出`）与 **「推荐可新增」**（标明 `主`/`副` 角色、理由、可跳转相似文献，支持单条一键 `+ 加入`、批量一键加入、一键触发 LLM 深度重排与精确 Undo 回滚），折叠态标题栏亦同步显示 `已添加 X · 可新增 Y`。
- **原生多机云同步（零外部服务端 · 严禁同步 API Key）**：
  - 默认通过 1 条带 `_smart-collections-sync` 标记的 Zotero 独立 Note 自动承载全部 Collection 档案、框架设计逻辑与边界规则，随 Zotero 官方账号免费同步到所有设备（不占附件存储配额）；
  - 采用 **逐 Collection 粒度 LWW（Last-Write-Wins）合并**，多机并发编辑不同目录互不覆盖，新设备冷安装自动拉取云端档案并热刷新本地 BM25 画像；同时可选镜像输出到外部 JSON（如 Git 仓库 / iCloud）。
- **三级置信度门控与安全回滚**：
  - **Tier 1（自动归档）**：仅对未归档或滞留非叶容器的条目，在双源共识且置信度 ≥ 0.85 时自动写入并附加 `auto-filed` 标签与 Undo 日志，绝不覆盖用户已手工分类的条目。
  - **Tier 2（人工确认）**：右侧 Item Pane 区块一键勾选应用（追加 / 替换）。
  - **Tier 3（离线降级）**：无 Key 或断网自动降级纯 BM25 推荐，永不静默写入。

## 安装与使用（Zotero 8 / 9 / 10 / 11）

1. **直接下载安装（推荐）**：前往 [GitHub Releases](https://github.com/loveychen/zotero-smart-collections/releases/latest) 下载 `zotero-smart-collections-*.xpi`，打开 Zotero → `Tools`（工具）→ `Plugins`（插件）→ 右上角齿轮 → `Install Plugin From File...`（或直接拖入 `.xpi`）。
2. **源码构建 `.xpi`**：
   ```bash
   pnpm install
   pnpm package
   ```
   产物输出至 `dist/zotero-smart-collections-0.10.0.xpi` 与 `dist/update.json`。
3. **两步上手流程**：
   - **第一步（维护目录档案）**：在 Zotero Settings → `Smart Collections` 或右键任意 Collection → `① 打开全库 Collection 信息与 Prompt 管理中心...`，可导入自定义分类规范 Markdown（如 `collection-taxonomy.md`），或对尚未维护的目录点击 **「AI 一键冷启动空白目录」**（或「本地 BM25 离线冷启动」），审阅后保存并同步 BM25。
   - **第二步（文献智能分组）**：新文献入库自动触发，或选中单篇/多篇文献在右侧栏 `Smart Collections` 区块及右键菜单执行推荐与批量整理（支持 `2 / 4 / 6 / 8` 路并发分析与分块事务写入）。

## 许可协议

[MIT License](./LICENSE)

## 开发与评测命令

```bash
pnpm typecheck     # TypeScript 严格类型检查
pnpm test          # Vitest 核心算法、CollectionSpec 与门控单元测试
pnpm eval:offline  # 基于 ~/Zotero/zotero.sqlite 只读快照的离线召回与延迟基准
pnpm build         # 仅打包 build/ 目录
pnpm package       # 构建并打包 dist/zotero-smart-collections-<version>.xpi
```
