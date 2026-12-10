import { RegistryContext } from "@effect/atom-react";
import {
  type AuthEnvironmentScope,
  type AuthSessionState,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { VoiceInputSetup } from "./VoiceInputSetup";

const workstation = EnvironmentId.make("workstation");
const sessions = vi.hoisted(() => new Map<string, unknown>());
// The host's answer about this client's session, which each test sets.
vi.mock(import("@t3tools/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((
      ...args: Parameters<typeof actual.createEnvironmentSessionAtoms>
    ) => {
      const atoms = actual.createEnvironmentSessionAtoms(...args);
      return {
        ...atoms,
        sessionStateAtom: (id: EnvironmentId) =>
          (sessions.get(id) as ReturnType<typeof atoms.sessionStateAtom> | undefined) ??
          atoms.sessionStateAtom(id),
      };
    }) as typeof actual.createEnvironmentSessionAtoms,
  };
});

const sessionAtom = Atom.make(
  AsyncResult.initial<AuthSessionState, Error>() as AsyncResult.AsyncResult<
    AuthSessionState,
    Error
  >,
).pipe(Atom.keepAlive);
sessions.set(workstation, sessionAtom);
const holding = (permissions: ReadonlyArray<AuthEnvironmentScope>) =>
  AsyncResult.success({
    authenticated: true,
    scopes: permissions,
    permissions,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
  } satisfies AuthSessionState);

function wizard(open: boolean) {
  return (
    <VoiceInputSetup
      open={open}
      step={1}
      environmentId={null}
      status={null}
      model={null}
      language={null}
      downloading={false}
      error={null}
      onOpenChange={() => {}}
      onRetryCatalog={null}
      onDownload={() => {}}
      onCancelDownload={() => {}}
      onStartRecording={() => {}}
    />
  );
}

it.each([
  {
    name: "a saved microphone",
    settings: {
      voiceMicrophone: "",
      voiceMicrophones: [
        { kind: "device" as const, deviceId: "usb-mic-1", label: "USB Mic" },
        { kind: "default" as const },
      ],
    },
    pendingLabel: "USB Mic",
  },
] as const)(
  "keeps $name selectable before device ids are known",
  async ({ settings, pendingLabel }) => {
    const previous = getClientSettings();
    using cleanup = new DisposableStack();
    cleanup.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...previous, ...settings });

    const pending = Promise.withResolvers<MediaDeviceInfo[]>();
    const mediaDevices = navigator.mediaDevices;
    using enumeration = vi
      .spyOn(mediaDevices, "enumerateDevices")
      .mockReturnValueOnce(pending.promise);

    await using _screen = await render(wizard(true));
    const picker = page.getByRole("combobox", { name: "Microphone", exact: true });
    const unplugged = page.getByText("That microphone is unplugged. Pick another one.");

    await expect.element(picker).toBeDisabled();
    await expect.element(picker).toHaveTextContent(pendingLabel);
    await expect.element(unplugged).not.toBeInTheDocument();

    await act(async () => {
      pending.resolve([
        { deviceId: "", label: "", groupId: "", kind: "audioinput" } as MediaDeviceInfo,
      ]);
    });
    await expect.element(picker).toBeEnabled();
    await expect.element(picker).toHaveTextContent(pendingLabel);
    await expect.element(unplugged).not.toBeInTheDocument();

    await picker.click();
    const savedOption = page.getByRole("option", { name: pendingLabel, exact: true });
    await expect.element(savedOption).toBeVisible();
    await expect.element(savedOption).toHaveAttribute("aria-selected", "true");
    await savedOption.click();
    await expect.element(savedOption).not.toBeInTheDocument();
    await expect.element(picker).toHaveTextContent(pendingLabel);

    enumeration.mockResolvedValueOnce([
      {
        deviceId: "usb-mic-1",
        label: "USB Mic (Live)",
        groupId: "usb",
        kind: "audioinput",
      } as MediaDeviceInfo,
    ]);
    await act(async () => {
      mediaDevices.dispatchEvent(new Event("devicechange"));
    });
    await expect.element(picker).toHaveTextContent("USB Mic (Live)");
    await expect.element(unplugged).not.toBeInTheDocument();

    enumeration.mockResolvedValueOnce([
      {
        deviceId: "built-in",
        label: "Built-in Mic",
        groupId: "built-in",
        kind: "audioinput",
      } as MediaDeviceInfo,
    ]);
    await act(async () => {
      mediaDevices.dispatchEvent(new Event("devicechange"));
    });
    await expect.element(picker).toHaveTextContent("System default");
    await expect.element(unplugged).not.toBeInTheDocument();
  },
);

const model = {
  id: "base.en",
  name: "Whisper base (English)",
  description: "",
  size: 142 * 1024 * 1024,
  languages: ["en"],
  accuracy: 0.9,
  speed: 0.9,
  recommended: true,
  supportsStreaming: true,
  supportsLanguageDetection: false,
  supportsTranslation: false,
  active: false,
  state: "downloadable",
} as never;
const status = { supported: true, state: "missing-model" } as never;

function downloadStep() {
  return (
    <VoiceInputSetup
      open
      step={0}
      environmentId={workstation}
      status={status}
      model={model}
      language="en"
      downloading={false}
      error={null}
      onOpenChange={() => {}}
      onRetryCatalog={null}
      onDownload={() => {}}
      onCancelDownload={() => {}}
      onStartRecording={() => {}}
    />
  );
}

it("offers to widen a threads-only session instead of a dead end", async () => {
  await act(async () =>
    appAtomRegistry.set(
      sessionAtom,
      holding([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
    ),
  );
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>{downloadStep()}</RegistryContext.Provider>,
  );

  await expect.element(page.getByText("Needs an admin to download")).not.toBeInTheDocument();
  await expect.element(page.getByText("settings:write")).toBeVisible();
  const getAccess = page.getByRole("button", { name: "Get access" });
  await expect.element(getAccess).toBeEnabled();
  await act(async () => (getAccess.element() as HTMLElement).click());
  const dialog = page.getByRole("dialog", { name: "Get full access to workstation" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "Pair again" })).toBeEnabled();

  await act(async () =>
    (dialog.getByRole("button", { name: "Cancel" }).element() as HTMLElement).click(),
  );
  await expect.element(dialog).not.toBeInTheDocument();

  await act(async () => appAtomRegistry.set(sessionAtom, holding(AuthStandardClientScopes)));
  await expect.element(page.getByRole("button", { name: "Download model" })).toBeEnabled();
});
