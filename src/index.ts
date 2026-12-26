import { SmartCollectionsService } from "./service.ts";
import { initBatchDialogWindow } from "./ui/batch-dialog.ts";
import { CollectionPaneInspectorUI } from "./ui/collection-pane-inspector.ts";
import { ItemPaneSectionUI } from "./ui/item-pane-section.ts";
import { ContextMenuUI } from "./ui/menu.ts";
import { PreferencesPaneUI } from "./ui/preferences.ts";
import {
  initPromptManagerWindow,
  openPromptManagerDialog,
} from "./ui/prompt-manager-dialog.ts";
import {
  initQuickTriageWindow,
  openQuickTriageDialog,
} from "./ui/quick-triage-dialog.ts";

const PLUGIN_ID = "smart-collections@loveychen.github.io";

class ZoteroSmartCollectionsPlugin {
  readonly service = new SmartCollectionsService();
  private itemPane: ItemPaneSectionUI;
  private collectionInspector: CollectionPaneInspectorUI;
  private menu: ContextMenuUI;
  private prefsPane: PreferencesPaneUI;
  private started = false;

  constructor() {
    this.itemPane = new ItemPaneSectionUI(PLUGIN_ID, this.service);
    this.collectionInspector = new CollectionPaneInspectorUI(this.service);
    this.menu = new ContextMenuUI(PLUGIN_ID, this.service);
    this.prefsPane = new PreferencesPaneUI(PLUGIN_ID, this.service);
  }

  async startup(params: { id: string; version: string; rootURI: string }): Promise<void> {
    if (this.started) return;
    this.started = true;

    await this.service.startup(params.rootURI);
    this.itemPane.register();
    this.collectionInspector.start();
    this.menu.register();
    this.prefsPane.register();

    // Ensure localization & right-pane collection inspector are mounted into already-open windows
    for (const win of Zotero.getMainWindows?.() ?? []) {
      this.onMainWindowLoad(win);
    }

    Zotero.debug(
      `[SmartCollections] Started v${params.version} (${params.id})`,
    );
  }

  onMainWindowLoad(win: any): void {
    try {
      win?.MozXULElement?.insertFTLIfNeeded("smart-collections.ftl");
    } catch {
      // ignore
    }
    try {
      this.collectionInspector.attachWindow(win);
    } catch (err) {
      Zotero.debug(`[SmartCollections] Failed attaching collection inspector: ${String(err)}`);
    }
  }

  onMainWindowUnload(win: any): void {
    this.collectionInspector.detachWindow(win);
  }

  onPrefsLoad(win: Window): void {
    this.prefsPane.onPaneLoad(win);
  }

  onBatchDialogLoad(win: Window): void {
    initBatchDialogWindow(win);
  }

  onPromptManagerLoad(win: Window): void {
    initPromptManagerWindow(win);
  }

  onQuickTriageLoad(win: Window): void {
    initQuickTriageWindow(win);
  }

  openPromptManager(): void {
    openPromptManagerDialog(this.service);
  }

  openQuickTriage(initialText?: string): void {
    openQuickTriageDialog(this.service, { initialText });
  }

  shutdown(): void {
    if (!this.started) return;
    this.started = false;
    this.itemPane.unregister();
    this.collectionInspector.shutdown();
    this.menu.unregister();
    this.prefsPane.unregister();
    this.service.shutdown();
    Zotero.debug("[SmartCollections] Shut down cleanly");
  }
}

const instance = new ZoteroSmartCollectionsPlugin();
Zotero.SmartCollections = instance;
if (typeof _globalThis !== "undefined") {
  _globalThis.SmartCollections = instance;
}
