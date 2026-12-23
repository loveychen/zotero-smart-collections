/**
 * Live Zotero 10/11 Theme Bridge.
 * Mirrors computed Zotero CSS custom properties from the main Zotero window onto
 * standalone XHTML dialogs (batch-dialog, prompt-manager) so they automatically
 * adapt to macOS/Windows Light & Dark modes, Zotero's independent Appearance setting,
 * AND third-party Zotero theme plugins.
 */

const ZOTERO_THEME_VARS = [
  "--color-background",
  "--color-sidepane",
  "--color-toolbar",
  "--color-tabbar",
  "--color-button",
  "--color-border",
  "--color-border50",
  "--color-panedivider",
  "--color-stripe",
  "--fill-primary",
  "--fill-secondary",
  "--fill-tertiary",
  "--fill-quarternary",
  "--fill-quinary",
  "--material-sidepane",
  "--material-mix-quinary",
  "--material-mix-quarternary",
  "--accent-blue",
  "--accent-azure",
  "--accent-teal",
  "--accent-green",
  "--accent-yellow",
  "--accent-orange",
  "--accent-red",
  "--accent-gold",
  "--tag-purple",
];

function parseRgbLuminance(colorStr: string): number | null {
  const s = colorStr.trim().toLowerCase();
  const rgbMatch = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]) / 255;
    const g = Number(rgbMatch[2]) / 255;
    const b = Number(rgbMatch[3]) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const hexMatch = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hexMatch) {
    let hex = hexMatch[1]!;
    if (hex.length === 3) {
      hex = hex[0]! + hex[0]! + hex[1]! + hex[1]! + hex[2]! + hex[2]!;
    }
    const r = parseInt(hex.slice(0, 2), 16) / 255;
    const g = parseInt(hex.slice(2, 4), 16) / 255;
    const b = parseInt(hex.slice(4, 6), 16) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  return null;
}

/**
 * Sync Zotero's live computed theme CSS variables onto a standalone dialog window,
 * and keep them updated if the user changes theme while the dialog is open.
 */
export function syncDialogTheme(dialogWin: Window): () => void {
  const apply = (): void => {
    try {
      const mainWin = (dialogWin.opener as any)?.Zotero
        ? (dialogWin.opener as Window)
        : Zotero.getMainWindow?.();
      const targetRoot = dialogWin.document.documentElement;
      if (!targetRoot) return;

      let resolvedBg = "";
      if (mainWin?.document?.documentElement) {
        const cs = mainWin.getComputedStyle(mainWin.document.documentElement);
        for (const varName of ZOTERO_THEME_VARS) {
          const val = cs.getPropertyValue(varName).trim();
          if (val) {
            targetRoot.style.setProperty(varName, val);
            if (varName === "--color-background") resolvedBg = val;
          }
        }
        // Fallback: inspect main window body background if --color-background wasn't set
        if (!resolvedBg && mainWin.document.body) {
          resolvedBg = mainWin.getComputedStyle(mainWin.document.body).backgroundColor;
        }
      }

      const lum = resolvedBg ? parseRgbLuminance(resolvedBg) : null;
      const isDark =
        lum !== null
          ? lum < 0.45
          : Boolean(dialogWin.matchMedia?.("(prefers-color-scheme: dark)")?.matches);

      targetRoot.dataset.scTheme = isDark ? "dark" : "light";
      targetRoot.style.colorScheme = isDark ? "dark" : "light";
    } catch {
      // Fallback to prefers-color-scheme CSS rules in the dialog stylesheet
    }
  };

  apply();

  const cleanups: Array<() => void> = [];
  try {
    const mq = dialogWin.matchMedia?.("(prefers-color-scheme: dark)");
    if (mq?.addEventListener) {
      mq.addEventListener("change", apply);
      cleanups.push(() => mq.removeEventListener("change", apply));
    }
  } catch {
    // ignore
  }

  try {
    const mainWin = Zotero.getMainWindow?.();
    if (mainWin?.document?.documentElement && (dialogWin as any).MutationObserver) {
      const obs = new (dialogWin as any).MutationObserver(() => apply());
      obs.observe(mainWin.document.documentElement, {
        attributes: true,
        attributeFilter: ["style", "class", "theme", "data-theme", "lwtheme"],
      });
      cleanups.push(() => obs.disconnect());
    }
  } catch {
    // ignore
  }

  const cleanup = (): void => {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };
  dialogWin.addEventListener("unload", cleanup, { once: true });
  return cleanup;
}

/**
 * Adaptive semantic badge / text CSS helpers using Zotero native CSS variables + color-mix().
 * Works cleanly in Light mode, Dark mode, and custom Zotero themes with guaranteed contrast.
 */
export function semanticPillStyle(
  accentVar:
    | "--accent-blue"
    | "--accent-teal"
    | "--accent-green"
    | "--accent-yellow"
    | "--accent-orange"
    | "--accent-red"
    | "--tag-purple"
    | "--fill-secondary",
  fallbackHex: string,
): string {
  const c = `var(${accentVar}, ${fallbackHex})`;
  return `background:color-mix(in srgb, ${c} 15%, transparent);color:color-mix(in srgb, ${c} 76%, var(--fill-primary, currentColor));border:1px solid color-mix(in srgb, ${c} 28%, transparent);`;
}

export function semanticTintBg(
  accentVar:
    | "--accent-blue"
    | "--accent-teal"
    | "--accent-green"
    | "--accent-yellow"
    | "--accent-red",
  fallbackHex: string,
  pct = 9,
): string {
  return `color-mix(in srgb, var(${accentVar}, ${fallbackHex}) ${pct}%, transparent)`;
}

export function semanticFg(
  accentVar:
    | "--accent-blue"
    | "--accent-teal"
    | "--accent-green"
    | "--accent-yellow"
    | "--accent-orange"
    | "--accent-red"
    | "--tag-purple",
  fallbackHex: string,
): string {
  return `color-mix(in srgb, var(${accentVar}, ${fallbackHex}) 80%, var(--fill-primary, currentColor))`;
}
