/* global Zotero, Services, Components, APP_SHUTDOWN */

var chromeHandle;

function install() {}

async function startup({ id, version, resourceURI, rootURI }) {
  await Zotero.initializationPromise;

  let resolvedRoot = rootURI || (resourceURI ? resourceURI.spec : "");
  if (!resolvedRoot.endsWith("/")) {
    resolvedRoot += "/";
  }

  const aomStartup = Components.classes[
    "@mozilla.org/addons/addon-manager-startup;1"
  ].getService(Components.interfaces.amIAddonManagerStartup);
  const manifestURI = Services.io.newURI(resolvedRoot + "manifest.json");
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "smart-collections", resolvedRoot + "content/"],
  ]);

  const ctx = {
    rootURI: resolvedRoot,
    Zotero,
    Services,
  };
  ctx._globalThis = ctx;

  const scriptURL = resolvedRoot + "content/scripts/smart-collections.js";
  if (typeof Services.scriptloader.loadSubScriptWithOptions === "function") {
    Services.scriptloader.loadSubScriptWithOptions(scriptURL, {
      target: ctx,
      allowUnsafeURL: true,
    });
  } else {
    Services.scriptloader.loadSubScript(scriptURL, ctx);
  }

  if (Zotero.SmartCollections) {
    await Zotero.SmartCollections.startup({
      id,
      version,
      rootURI: resolvedRoot,
    });
  }
}

async function onMainWindowLoad({ window }) {
  if (Zotero.SmartCollections) {
    Zotero.SmartCollections.onMainWindowLoad(window);
  }
}

async function onMainWindowUnload({ window }) {
  if (Zotero.SmartCollections) {
    Zotero.SmartCollections.onMainWindowUnload(window);
  }
}

function shutdown({ id, version, resourceURI, rootURI }, reason) {
  if (typeof APP_SHUTDOWN !== "undefined" && reason === APP_SHUTDOWN) {
    return;
  }

  try {
    if (typeof Zotero !== "undefined" && Zotero.SmartCollections) {
      Zotero.SmartCollections.shutdown();
      delete Zotero.SmartCollections;
    }
  } catch (e) {
    if (typeof Zotero !== "undefined") {
      Zotero.logError(e);
    }
  } finally {
    if (chromeHandle) {
      try {
        chromeHandle.destruct();
      } catch (e) {
        if (typeof Zotero !== "undefined") {
          Zotero.logError(e);
        }
      }
      chromeHandle = null;
    }
  }
}

function uninstall() {}
