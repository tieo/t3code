import type {
  ConfirmDialogOptions,
  ContextMenuItem,
  ContextMenuSource,
  LocalApi,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { isWebUrl } from "./browser/webUrl";
import { requestConfirmDialog } from "./confirmDialog";
import { dismissContextMenu, showContextMenuFallback } from "./contextMenuFallback";
import { readBrowserClientSettings, writeBrowserClientSettings } from "./clientPersistenceStorage";
import { m } from "./i18n/messages";

let cachedApi: LocalApi | undefined;

export async function openResolvedWebLink(target: string | (() => Promise<string>)): Promise<void> {
  const cannotOpen = () => new Error(m(msg("Unable to open link.")));
  if (window.desktopBridge) {
    if (
      !(await window.desktopBridge.openExternal(
        typeof target === "string" ? target : await target(),
      ))
    )
      throw cannotOpen();
    return;
  }

  if (typeof target === "string" && !isWebUrl(target)) throw cannotOpen();

  // Open during the click, before a file grant or other async URL resolution starts.
  const opened = window.open("", "_blank");
  if (!opened) throw cannotOpen();
  opened.opener = null;
  try {
    const url = typeof target === "string" ? target : await target();
    if (!isWebUrl(url) || opened.closed) throw cannotOpen();
    const link = opened.document.createElement("a");
    link.href = url;
    link.rel = "noreferrer";
    opened.document.body.append(link);
    link.click();
  } catch (error) {
    opened.close();
    throw error;
  }
}

export function createLocalApi(): LocalApi {
  return {
    dialogs: {
      pickFolder: async (options) => {
        if (!window.desktopBridge) return null;
        return window.desktopBridge.pickFolder(options);
      },
      confirm: async (message, options?: ConfirmDialogOptions) => {
        return requestConfirmDialog(message, options) ?? false;
      },
    },
    shell: {
      openExternal: openResolvedWebLink,
      openSystemSettings: async (pane) => {
        if (!window.desktopBridge) {
          throw new Error(m(msg("Unable to open System Settings.")));
        }
        const opened = await window.desktopBridge.openSystemSettings(pane);
        if (!opened) {
          throw new Error(m(msg("Unable to open System Settings.")));
        }
      },
    },
    contextMenu: {
      show: async <T extends string>(
        items: readonly ContextMenuItem<T>[],
        position?: { x: number; y: number },
        source?: ContextMenuSource,
      ): Promise<T | null> => {
        if (window.desktopBridge) {
          return window.desktopBridge.showContextMenu(items, position, source) as Promise<T | null>;
        }
        return showContextMenuFallback(items, position, source);
      },
      // Unlike native menus, the DOM fallback needs dismissal when underlying state disappears.
      close: async () => {
        if (!window.desktopBridge) {
          dismissContextMenu();
        }
      },
    },
    persistence: {
      getClientSettings: async () => {
        if (window.desktopBridge) {
          return window.desktopBridge.getClientSettings();
        }
        return readBrowserClientSettings();
      },
      setClientSettings: async (settings) => {
        if (window.desktopBridge) {
          return window.desktopBridge.setClientSettings(settings);
        }
        writeBrowserClientSettings(settings);
      },
    },
  };
}

export function readLocalApi(): LocalApi | undefined {
  if (typeof window === "undefined") return undefined;
  if (cachedApi) return cachedApi;

  cachedApi = createLocalApi();
  return cachedApi;
}

export function ensureLocalApi(): LocalApi {
  const api = readLocalApi();
  if (!api) {
    throw new Error("Local API not found");
  }
  return api;
}
