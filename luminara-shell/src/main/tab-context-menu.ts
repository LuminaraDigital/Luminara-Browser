import { clipboard, Menu, type MenuItemConstructorOptions, type WebContents } from "electron";

export function attachTabContextMenu(
  wc: WebContents,
  opts: {
    loginItems: (passwordField: boolean) => MenuItemConstructorOptions[];
    spaceId: string;
    onShare: (allowBatch: boolean) => void;
    onInspectRea?: () => void;
    onOpenLinkNewTab: (spaceId: string, url: string, background: boolean) => void;
  }
): void {
  wc.on("context-menu", (_ev, params) => {
    const items: MenuItemConstructorOptions[] = [];
    if (params.frame === wc.mainFrame) {
      const loginItems = opts.loginItems(params.formControlType === "input-password");
      if (loginItems.length) items.push(...loginItems, { type: "separator" });
    }

    if (params.linkURL && /^https?:\/\//i.test(params.linkURL)) {
      items.push(
        {
          label: "Open Link in New Tab",
          click: () => opts.onOpenLinkNewTab(opts.spaceId, params.linkURL, false)
        },
        {
          label: "Open Link in Background Tab",
          click: () => opts.onOpenLinkNewTab(opts.spaceId, params.linkURL, true)
        },
        {
          label: "Copy Link Address",
          click: () => clipboard.writeText(params.linkURL)
        },
        { type: "separator" }
      );
    }

    if (params.selectionText) {
      items.push({ label: "Copy", role: "copy" });
    }
    if (params.isEditable) {
      items.push(
        { label: "Cut", role: "cut" },
        { label: "Paste", role: "paste" },
        { label: "Select All", role: "selectAll" }
      );
    }
    if (params.selectionText || params.isEditable) {
      items.push({ type: "separator" });
    }

    items.push(
      {
        label: "Share this tab read-only and copy agent connection",
        enabled: /^https?:\/\//i.test(wc.getURL()) && !wc.isLoadingMainFrame(),
        click: () => opts.onShare(false)
      },
      {
        label: "Share this site for signed-out batch reads and copy agent connection",
        enabled: /^https?:\/\//i.test(wc.getURL()) && !wc.isLoadingMainFrame(),
        click: () => opts.onShare(true)
      },
      {
        label: "Inspect this tab with REA",
        enabled: Boolean(opts.onInspectRea) && /^https?:\/\//i.test(wc.getURL()) && !wc.isLoadingMainFrame(),
        click: () => opts.onInspectRea?.()
      },
      {
        label: "Back",
        enabled: wc.navigationHistory.canGoBack(),
        click: () => wc.navigationHistory.goBack()
      },
      {
        label: "Forward",
        enabled: wc.navigationHistory.canGoForward(),
        click: () => wc.navigationHistory.goForward()
      },
      {
        label: "Reload",
        click: () => wc.reload()
      },
      { type: "separator" },
      {
        label: "Inspect Element",
        click: () => {
          if (!wc.isDestroyed()) wc.inspectElement(params.x, params.y);
        }
      }
    );

    Menu.buildFromTemplate(items).popup();
  });
}
