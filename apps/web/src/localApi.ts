import type {
  ConfirmDialogOptions,
  ContextMenuItem,
  ContextMenuSource,
  LocalApi,
} from "@t3tools/contracts/ipc";
import { getMessages, msg } from "gt-react";

import { isWebUrl } from "@t3tools/shared/url";
import { requestConfirmDialog } from "./confirmDialog";
import { dismissContextMenu, showContextMenuFallback } from "./contextMenuFallback";
import { readBrowserClientSettings, writeBrowserClientSettings } from "./clientPersistenceStorage";

let cachedApi: LocalApi | undefined;

export async function openExternalUrl(resolveUrl: () => string | Promise<string>): Promise<void> {
  const bridge = window.desktopBridge;
  // Reserve the web tab during the click, before a fresh asset grant or HTTP check.
  const opened = bridge ? null : window.open("", "_blank");
  if (opened) opened.opener = null;
  const unavailable = async () => new Error((await getMessages())(msg("Unable to open link.")));
  try {
    if (!bridge && !opened) throw await unavailable();
    const url = await resolveUrl();
    if (bridge) {
      if (!(await bridge.openExternal(url))) throw await unavailable();
    } else if (opened) {
      if (!isWebUrl(url)) throw await unavailable();
      const link = opened.document.createElement("a");
      link.href = url;
      link.rel = "noreferrer";
      opened.document.body.append(link);
      link.click();
    }
  } catch (error) {
    opened?.close();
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
      openExternal: (url) => openExternalUrl(() => url),
      openSystemSettings: async (pane) => {
        const m = await getMessages();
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
        options?: { minWidth: number },
      ): Promise<T | null> => {
        const m = await getMessages();
        return showContextMenuFallback(items, position, source, m, options?.minWidth);
      },
      close: async () => {
        dismissContextMenu();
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
