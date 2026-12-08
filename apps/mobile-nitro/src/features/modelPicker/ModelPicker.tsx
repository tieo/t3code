import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveUnstartedThreadModelSelection } from "@t3tools/client-runtime/state/unstarted-thread-model";
import {
  DEFAULT_SERVER_SETTINGS,
  managedRuntimeModeDenial,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderOptionDescriptor,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import {
  modelFavoriteChanges,
  resolveModelFavoriteSlug,
  resolveModelPreferences,
} from "@t3tools/shared/serverSettings";
import { T3UIKit } from "app-t3uikit";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  createListDataSource,
  List,
  type ListRenderers,
  renderRoot,
  Text,
  useRootContext,
  View,
  ViewController,
} from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useViewControllerSize } from "../../navigation/createSheetStackNavigator.tsx";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  defaultNewThreadModel,
  defaultNewThreadRuntimeMode,
  newChatDraftAtom,
} from "../../state/newChat.ts";
import { serverEnvironment } from "../../state/server.ts";
import {
  type ComposerSettings,
  composerModelPick,
  composerSettingsAtom,
  environmentProjects,
  environmentThreadShells,
  selectThreadModel,
  setComposerRuntimeMode,
} from "../../state/threads.ts";
import { readIOSChromePosture } from "../../ui/chromePosture.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { SwitchGlyph } from "../settings/controls.tsx";
import {
  buildModelOptions,
  findModelOption,
  groupByProvider,
  type ModelOption,
  optionDescriptors,
  withOption,
} from "./modelOptions.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
export type DraftModelPickerTarget = {
  readonly kind: "draft";
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly selection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
  readonly onSelectModel: (selection: ModelSelection) => void;
  readonly onUpdateRuntimeMode: (runtimeMode: RuntimeMode) => void;
};
type PickerTarget = ThreadRef | DraftModelPickerTarget;
type Rail = "favorites" | string;

function isDraftTarget(target: PickerTarget | null): target is DraftModelPickerTarget {
  return target !== null && "kind" in target && target.kind === "draft";
}

// apps/mobile's RUNTIME_MODE_CHOICES labels.
export const RUNTIME_MODE_CHOICES: ReadonlyArray<{
  readonly mode: RuntimeMode;
  readonly label: string;
}> = [
  { mode: "approval-required", label: msg("Supervised") },
  { mode: "auto-accept-edits", label: msg("Auto-accept edits") },
  { mode: "auto", label: msg("Auto") },
  { mode: "full-access", label: msg("Full access") },
];

// The picker is one native sheet, reused: these say which thread or draft it edits and what it shows.
const targetAtom = Atom.make<PickerTarget | null>(null).pipe(Atom.keepAlive);
const queryAtom = Atom.make("").pipe(Atom.keepAlive);
/** The providers whose older models "Show more" has revealed, until the sheet opens again. */
const expandedLegacyAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);
const railAtom = Atom.make<Rail | null>(null).pipe(Atom.keepAlive);
/**
 * A model picked in the sheet but not yet applied, with any options changed on it: the checkmark
 * applies it and closing discards it, as in apps/mobile. Runtime and the applied model's own
 * options still apply at once.
 */
const pendingAtom = Atom.make<{
  readonly selection: ModelSelection;
  /** The applied model's key when it was picked; another client changing it voids the pick. */
  readonly over: string | null;
} | null>(null).pipe(Atom.keepAlive);
/**
 * The folded iPhone Duo's sheet has its search field in the bar, under the title. The sheet keeps
 * the bar it opened with, so this is read as it opens, not followed through a fold.
 */
const searchInBarAtom = Atom.make(false).pipe(Atom.keepAlive);

/** The thread's model and permissions as the next message uses them: the composer's picks first. */
export function useThreadPicks(ref: ThreadRef | null) {
  const shell = useAtomValue(ref ? environmentThreadShells.threadShellAtom(ref) : NO_SHELL);
  const settings = useAtomValue(ref ? composerSettingsAtom(ref) : NO_SETTINGS);
  const config = useAtomValue(serverEnvironment.configValueAtom(ref?.environmentId ?? null));
  // A new-thread draft has no shell yet: its project and defaults stand in.
  const draft = useAtomValue(newChatDraftAtom);
  const draftProjectId =
    shell === null && draft !== null && draft.threadId === ref?.threadId ? draft.projectId : null;
  const projectId = shell?.projectId ?? draftProjectId;
  const project = useAtomValue(
    ref && projectId
      ? environmentProjects.projectAtom({ environmentId: ref.environmentId, projectId })
      : NO_PROJECT,
  );
  const selection: ModelSelection | null =
    composerModelPick(settings, shell?.modelSelection) ??
    (shell
      ? resolveUnstartedThreadModelSelection(shell, config?.providers ?? [], () =>
          defaultNewThreadModel(config, project),
        )
      : null) ??
    (draftProjectId ? defaultNewThreadModel(config, project) : null);
