import { VALUE_TIER_V2_META } from "../core/value-v2.ts";
import type { SmartCollectionsService } from "../service.ts";
import { openBatchDialog } from "./batch-dialog.ts";
import { openPromptManagerDialog } from "./prompt-manager-dialog.ts";
import { openQuickTriageDialog } from "./quick-triage-dialog.ts";

export class ContextMenuUI {
  private registeredMenuIDs: string[] = [];

  constructor(
    private pluginID: string,
    private service: SmartCollectionsService,
  ) {}

  register(): void {
    if (this.registeredMenuIDs.length > 0) return;

    const itemMenuID = Zotero.MenuManager.registerMenu({
      menuID: "sc-item-context-menu",
      pluginID: this.pluginID,
      target: "main/library/item",
      menus: [
        {
          menuType: "submenu",
          l10nID: "sc-menu-root",
          icon: "chrome://smart-collections/content/icons/icon-16.svg",
          menus: [
            {
              menuType: "menuitem",
              l10nID: "sc-menu-recommend-hybrid",
              onCommand: (_ev: any, context: any) => {
                void this.handleItemRecommend(context?.items ?? [], false);
              },
            },
            {
              menuType: "menuitem",
              l10nID: "sc-menu-recommend-bm25",
              onCommand: (_ev: any, context: any) => {
                void this.handleItemRecommend(context?.items ?? [], true);
              },
            },
            {
              menuType: "menuitem",
              l10nID: "sc-menu-assess-value",
              onCommand: (_ev: any, context: any) => {
                void this.handleItemValueAssess(context?.items ?? []);
              },
            },
            {
              menuType: "menuitem",
              l10nID: "sc-menu-quick-triage",
              onCommand: () => {
                openQuickTriageDialog(this.service);
              },
            },
            {
              menuType: "separator",
            },
            {
              menuType: "menuitem",
              l10nID: "sc-menu-undo-last",
              onShowing: (_ev: any, context: any) => {
                const items: any[] = context?.items ?? [];
                if (items.length !== 1) return false;
                const key = String(items[0]?.key ?? "");
                return Boolean(this.service.getLatestUndoForItem(key));
              },
              onCommand: (_ev: any, context: any) => {
                const items: any[] = context?.items ?? [];
                const key = String(items[0]?.key ?? "");
                const undo = this.service.getLatestUndoForItem(key);
                if (undo) {
                  void this.service.undoByRecordId(undo.id).then((ok) => {
                    if (ok) {
                      this.service.showToast("Smart Collections", "已撤销该条目的上次归档操作。");
                    }
                  });
                }
              },
            },
          ],
        },
      ],
    });

    const collectionMenuID = Zotero.MenuManager.registerMenu({
      menuID: "sc-collection-context-menu",
      pluginID: this.pluginID,
      target: "main/library/collection",
      menus: [
        {
          menuType: "submenu",
          l10nID: "sc-menu-root",
          icon: "chrome://smart-collections/content/icons/icon-16.svg",
          menus: [
            {
              menuType: "menuitem",
              l10nID: "sc-menu-edit-collection-spec",
              onShowing: (_ev: any, context: any) => Boolean(context?.collection?.key),
              onCommand: (_ev: any, context: any) => {
                const key = String(context?.collection?.key ?? "");
                if (key) {
                  openPromptManagerDialog(this.service, {
                    initialTab: "collections",
                    initialCollectionKey: key,
                  });
                }
              },
            },
            {
              menuType: "menuitem",
              l10nID: "sc-menu-coldstart-collection",
              onShowing: (_ev: any, context: any) => Boolean(context?.collection?.key),
              onCommand: (_ev: any, context: any) => {
                void this.handleSingleCollectionColdStart(context?.collection);
              },
            },
            {
              menuType: "menuitem",
              l10nID: "sc-menu-open-governance",
              onCommand: () => {
                openPromptManagerDialog(this.service, {
                  initialTab: "collections",
                });
              },
            },
            {
              menuType: "separator",
            },
            {
              menuType: "menuitem",
              l10nID: "sc-menu-organize-collection",
              onCommand: (_ev: any, context: any) => {
                void this.handleCollectionOrganize(context, false);
              },
            },
            {
              menuType: "menuitem",
              l10nID: "sc-menu-assess-collection-value",
              onShowing: (_ev: any, context: any) => Boolean(context?.collection?.id),
              onCommand: (_ev: any, context: any) => {
                void this.handleCollectionOrganize(context, true);
              },
            },
            {
              menuType: "menuitem",
              l10nID: "sc-menu-quick-triage",
              onCommand: () => {
                openQuickTriageDialog(this.service);
              },
            },
          ],
        },
      ],
    });

    const toolsMenuID = Zotero.MenuManager.registerMenu({
      menuID: "sc-tools-menu",
      pluginID: this.pluginID,
      target: "main/menubar/tools",
      menus: [
        {
          menuType: "submenu",
          l10nID: "sc-menu-root",
          icon: "chrome://smart-collections/content/icons/icon-16.svg",
          menus: [
            {
              menuType: "menuitem",
              l10nID: "sc-menu-quick-triage",
              onCommand: () => {
                openQuickTriageDialog(this.service);
              },
            },
            {
              menuType: "menuitem",
              l10nID: "sc-menu-open-governance",
              onCommand: () => {
                openPromptManagerDialog(this.service, {
                  initialTab: "collections",
                });
              },
            },
            {
              menuType: "menuitem",
              l10nID: "sc-menu-open-value-rubric",
              onCommand: () => {
                openPromptManagerDialog(this.service, {
                  initialTab: "value",
                });
              },
            },
          ],
        },
      ],
    });

    if (itemMenuID) this.registeredMenuIDs.push(itemMenuID);
    if (collectionMenuID) this.registeredMenuIDs.push(collectionMenuID);
    if (toolsMenuID) this.registeredMenuIDs.push(toolsMenuID);
  }

  unregister(): void {
    for (const id of this.registeredMenuIDs) {
      try {
        Zotero.MenuManager.unregisterMenu(id);
      } catch {
        // ignore
      }
    }
    this.registeredMenuIDs = [];
  }

  private async handleItemRecommend(
    rawItems: any[],
    forceBM25Only: boolean,
  ): Promise<void> {
    const regularItems = rawItems.filter(
      (it) => it && it.isRegularItem?.() && !it.deleted,
    );
    if (regularItems.length === 0) return;

    if (regularItems.length === 1) {
      const item = regularItems[0];
      this.service.showToast(
        "Smart Collections",
        `正在分析《${String(item.getField("title", false, true) ?? "").slice(0, 40)}》...`,
      );
      const res = await this.service.recommendItem(Number(item.id), {
        allowAutoFile: false,
        forceBM25Only,
        waitForFulltext: true,
      });
      if (res && res.selected.length > 0) {
        const names = res.selected.map((s) => s.name).join(" + ");
        this.service.showToast(
          "Smart Collections · 推荐已就绪",
          `推荐：${names}（请在右侧 Smart Collections 面板勾选应用）`,
        );
      }
      return;
    }

    const itemIDs = regularItems.map((it) => Number(it.id));
    openBatchDialog(this.service, {
      title: `批量智能分组（已选 ${itemIDs.length} 篇）`,
      itemIDs,
      defaultForceBM25: forceBM25Only,
    });
  }

  private async handleSingleCollectionColdStart(col: any): Promise<void> {
    if (!col?.key) return;
    const key = String(col.key);
    const name = String(col.name ?? key);
    this.service.showToast(
      "Smart Collections · 第一步冷启动",
      `正在为目录「${name}」生成描述与准入规则...`,
    );
    try {
      const cfg = this.service.getConfig();
      const canUseLLM =
        Boolean(cfg.llmBaseUrl.trim()) &&
        Boolean(cfg.llmModel.trim()) &&
        (cfg.llmPreset === "ollama" || Boolean(cfg.llmApiKey.trim()));

      const spec = canUseLLM
        ? await this.service.coldStartCollectionAI(key)
        : await this.service.coldStartCollectionOffline(key);

      const profile = this.service.getPromptProfile();
      await this.service.savePromptProfile({
        ...profile,
        collectionSpecs: {
          ...profile.collectionSpecs,
          [key]: spec,
        },
      });
      this.service.showToast(
        "Smart Collections · 目录档案草稿已生成",
        `已为「${name}」生成${canUseLLM ? " AI " : "本地 BM25 "}草稿，即将打开管理窗口供审阅确认。`,
      );
      openPromptManagerDialog(this.service, {
        initialTab: "collections",
        initialCollectionKey: key,
      });
    } catch (err) {
      this.service.showToast(
        "Smart Collections · 冷启动失败",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async handleItemValueAssess(rawItems: any[]): Promise<void> {
    const regularItems = rawItems.filter(
      (it) => it && it.isRegularItem?.() && !it.deleted,
    );
    if (regularItems.length === 0) return;

    if (regularItems.length === 1) {
      const item = regularItems[0];
      this.service.showToast(
        "Smart Collections · 深度价值评估",
        `正在结合全文与全库相似文献审计《${String(item.getField("title", false, true) ?? "").slice(0, 38)}》...`,
      );
      try {
        const res = await this.service.evaluateItemValue(Number(item.id), {
          waitForFulltext: true,
          autoApplyTag: this.service.getConfig().autoApplyValueTag,
        });
        if (res) {
          const { snapshot, decision } = res;
          if (snapshot.result.state === "rated") {
            const meta = VALUE_TIER_V2_META[snapshot.result.tier];
            this.service.showToast(
              `${meta.label} (${snapshot.result.score}/100)`,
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
      }
      return;
    }

    const itemIDs = regularItems.map((it) => Number(it.id));
    openBatchDialog(this.service, {
      title: `批量深度学习价值评估（已选 ${itemIDs.length} 篇 · 不改目录）`,
      itemIDs,
      defaultForceBM25: false,
      defaultMode: "value-only",
    });
  }

  private async handleCollectionOrganize(context: any, valueOnly = false): Promise<void> {
    const libID = Zotero.Libraries.userLibraryID;
    const cols = this.service.getCollectionsSnapshot();
    const col = context?.collection;

    if (col && col.id) {
      const itemIDs = await this.service.repo.findTargetItemsForBatch({
        libraryID: libID,
        collections: cols,
        leafOnly: this.service.getConfig().leafOnly,
        scope: "collection",
        collectionID: Number(col.id),
      });
      if (itemIDs.length === 0) {
        this.service.showToast("Smart Collections", "当前目录没有可处理的常规文献。");
        return;
      }
      openBatchDialog(this.service, {
        title: valueOnly
          ? `评估目录「${String(col.name ?? "")}」学习价值（${itemIDs.length} 篇 · 不改目录）`
          : `整理目录「${String(col.name ?? "")}」（${itemIDs.length} 篇）`,
        itemIDs,
        defaultForceBM25: false,
        defaultMode: valueOnly ? "value-only" : "confirm",
      });
      return;
    }

    const itemIDs = await this.service.repo.findTargetItemsForBatch({
      libraryID: libID,
      collections: cols,
      leafOnly: this.service.getConfig().leafOnly,
      scope: "unfiled-or-nonleaf",
    });
    if (itemIDs.length === 0) {
      this.service.showToast("Smart Collections", "太棒了！当前没有未归档或滞留非叶容器的文献。");
      return;
    }
    openBatchDialog(this.service, {
      title: `整理未归档 / 非叶容器文献（${itemIDs.length} 篇）`,
      itemIDs,
      defaultForceBM25: false,
      defaultMode: "confirm",
    });
  }
}
