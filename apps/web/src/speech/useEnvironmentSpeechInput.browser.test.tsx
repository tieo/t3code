import { useLayoutEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { composerTargetKey, useComposerDraftStore } from "../composerDraftStore";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { discardComposerDraft } from "../lib/discardComposerDraft";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type {
  EnvironmentSpeechModel,
  SpeechCustomWords,
  SpeechPostProcessingOptions,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { ComposerSpeechUnavailableButton } from "../components/chat/ComposerSpeechButton";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import type { createBrowserVoiceInputPlatform } from "./browserVoiceInput";
import {
  useEnvironmentSpeechInput,
  type VoiceInputPersistentDraft,
} from "./useEnvironmentSpeechInput";
import {
  chooseAudioDestination,
  chooseTranscriptCleanup,
  bindAudioGrant,
  pendingCloudAudioChoice,
} from "./voiceConsent";
import { writeBrowserClientSettings } from "../clientPersistenceStorage";

const mocks = vi.hoisted(() => ({
  voice: undefined as unknown as ReturnType<typeof useEnvironmentSpeechInput>,
  settings: {} as Record<string, unknown>,
  connected: new Set<string>(),
  voiceCapable: new Set<string>(),
  cloudVoiceCapable: new Set<string>(),
  canDictate: new Set<string>(),
  prepared: new Map<string, unknown>(),
  primaryEnvironmentId: "primary-env",
  statusRequests: [] as string[],
  statusUnavailable: false,
  statusTier: "accelerated" as "cpu" | "accelerated",
  modelState: "ready" as "ready" | "missing-model",
  statusModelId: "test-model",
  models: [] as EnvironmentSpeechModel[],
  catalogOffline: false,
  download: vi.fn<(modelId: string) => Promise<boolean | void>>(),
  selected: [] as string[],
  selectionFails: false,
  platforms: [] as string[],
  microphoneRequests: [] as string[],
  transcribeCalls: [] as string[],
  cleanupCalls: [] as string[],
  cleanupDraft: vi.fn(),
  cleanupOptions: [] as SpeechPostProcessingOptions[],
  recordingOptions: [] as SpeechTranscriptionOptions[],
  projectWords: {} as Record<string, SpeechCustomWords>,
  transcripts: [] as Array<string | Error>,
  committed: vi.fn(),
  draft: "",
  appleSpeech: false,
  storedDraft: "" as string | null,
  renders: 0,
  onLevel: undefined as ((level: number) => void) | undefined,
  reported: [] as Array<[string | null, string | null]>,
  phases: new Map<string, string>(),
}));

vi.mock("./reportVoiceUnavailable", () => ({
  reportVoiceUnavailable: (reason: string | null, environmentId: string | null) => {
    mocks.reported.push([reason, environmentId]);
  },
}));

vi.mock("../components/sidebar/mainAppLocation", () => ({
  useCloseAppModal: () => () => Promise.resolve(),
}));
// Partial: the voice setup's access dialog reads the real session atoms when it loads.
vi.mock("../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/session")>()),
  useEnvironmentScope: (id: string) => mocks.canDictate.has(id),
  usePreparedConnection: (environmentId: string | null) => {
    if (!environmentId || !mocks.connected.has(environmentId)) return Option.none();
    let prepared = mocks.prepared.get(environmentId);
    if (!prepared) {
      prepared = { environmentId, label: environmentId };
      mocks.prepared.set(environmentId, prepared);
    }
    return Option.some(prepared);
  },
}));
vi.mock("../state/clientHostEnvironment", () => ({ useIsClientHostEnvironment: () => false }));
function environmentPresentation(environmentId: string) {
  return {
    entry: { target: { label: environmentId } },
    connection: {
      phase:
        mocks.phases.get(environmentId) ??
        (mocks.connected.has(environmentId) ? "connected" : "disconnected"),
    },
    serverConfig: {
      environment: {
        capabilities: {
          voiceTranscription: mocks.voiceCapable.has(environmentId),
          cloudVoiceTranscription: mocks.cloudVoiceCapable.has(environmentId),
        },
      },
    },
  };
}

vi.mock("../state/environments", () => ({
  usePrimaryEnvironmentId: () => mocks.primaryEnvironmentId,
  useEnvironments: () => ({
    environments: [...mocks.connected].map((environmentId) => ({
      ...environmentPresentation(environmentId),
      environmentId,
      label: environmentId,
    })),
  }),
}));
vi.mock("../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentPresentations: {
      presentationAtom: (environmentId: string) =>
        Atom.make(
          mocks.connected.has(environmentId) || mocks.phases.has(environmentId)
            ? environmentPresentation(environmentId)
            : null,
        ),
    },
  };
});
vi.mock("../hooks/useSettings", () => ({
  updateClientSettings: vi.fn(),
  getClientSettings: () => ({ ...DEFAULT_CLIENT_SETTINGS, ...mocks.settings }),
  isClientSettingsHydrated: () => true,
  useClientSettingsHydrated: () => true,
  useClientSettings: (selector?: (settings: Record<string, unknown>) => unknown) => {
    const settings = { ...DEFAULT_CLIENT_SETTINGS, ...mocks.settings };
    return selector ? selector(settings) : settings;
  },
  readEnvironmentSettings: (environmentId: string) => ({
    ...DEFAULT_CLIENT_SETTINGS,
    ...mocks.settings,
    ...DEFAULT_SERVER_SETTINGS,
    projectSettingsOverrides: Object.fromEntries(
      Object.entries(environmentId === THREAD_ENV ? mocks.projectWords : {}).map(
        ([projectId, words]) => [projectId, { speechProjectCustomWords: words }],
      ),
    ),
  }),
  useEnvironmentSettings: (
    environmentId: string,
    selector: (settings: Record<string, unknown>) => unknown,
  ) =>
    selector({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: Object.fromEntries(
        Object.entries(environmentId === THREAD_ENV ? mocks.projectWords : {}).map(
          ([projectId, words]) => [projectId, { speechProjectCustomWords: words }],
        ),
      ),
    }),
}));
vi.mock("./runEnvironmentSpeech", () => ({ runEnvironmentSpeech: Effect.runPromise }));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("../hooks/showThreadUndoNotice", () => ({ showThreadUndoNotice: vi.fn() }));
vi.mock("../lib/attachmentUploadQueue", () => ({ releaseDraftAttachments: vi.fn() }));
vi.mock("@t3tools/client-runtime/voice-input", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/voice-input")>()),
  getEnvironmentSpeechStatus: (prepared: PreparedConnection) =>
    Effect.sync(() => {
      mocks.statusRequests.push(prepared.environmentId);
      if (mocks.statusUnavailable) throw new Error("Temporarily offline");
      return {
        supported: true,
        state: mocks.modelState,
        modelId: mocks.statusModelId,
        model: "Test",
        size: 1,
        supportsStreaming: false,
        supportsTranslation: false,
        acceleration: "auto",
        benchmarkTier: mocks.statusTier,
        modelUnloadTimeout: "min_15",
        gpuDevices: [],
      };
    }),
  downloadEnvironmentSpeechModel: (_prepared: PreparedConnection, modelId: string) =>
    Effect.promise(async () => {
      const cancelled = await mocks.download(modelId);
      return { models: mocks.models, cancelled: cancelled ?? false };
    }),
  selectEnvironmentSpeechModel: (_prepared: PreparedConnection, modelId: string) =>
    Effect.sync(() => {
      mocks.selected.push(modelId);
      if (mocks.selectionFails) throw new Error("selection failed");
      mocks.statusModelId = modelId;
      return { models: mocks.models };
    }),
  getEnvironmentSpeechModels: vi.fn((_prepared: PreparedConnection, includeBenchmarks = false) =>
    Effect.sync(() => {
      if (mocks.catalogOffline) throw new Error("Catalog offline");
      return {
        models: mocks.models.map(({ benchmark, ...model }) =>
          includeBenchmarks ? { ...model, ...(benchmark ? { benchmark } : {}) } : model,
        ),
      };
    }),
  ),
  postProcessEnvironmentTranscript: (
    prepared: PreparedConnection,
    transcript: string,
    draft: unknown,
    options: SpeechPostProcessingOptions,
  ) =>
    Effect.sync(() => {
      mocks.cleanupCalls.push(prepared.environmentId);
      mocks.cleanupDraft(draft);
      mocks.cleanupOptions.push(options);
      return { text: `Cleaned ${transcript}` };
    }),
}));
vi.mock("./appleSpeech", () => ({
  useAppleSpeechLocales: () => (mocks.appleSpeech ? ["en-US"] : []),
}));
vi.mock("./browserVoiceInput", () => ({
  createAppleSpeechVoiceInputPlatform: (
    input: Omit<Parameters<typeof createBrowserVoiceInputPlatform>[0], "getPrepared">,
  ) => mockPlatform(() => "apple-speech", input),
  createBrowserVoiceInputPlatform: (input: Parameters<typeof createBrowserVoiceInputPlatform>[0]) =>
    mockPlatform(() => input.getPrepared()?.environmentId ?? "unprepared", input),
}));

function mockPlatform(
  readEnvironmentId: () => string,
  input: Omit<Parameters<typeof createBrowserVoiceInputPlatform>[0], "getPrepared">,
) {
  mocks.onLevel = input.onLevel;
  // The session holds its platform before the connection arrives, so it is counted once used.
  let used = false;
  const use = () => {
    const environmentId = readEnvironmentId();
    if (!used) mocks.platforms.push(environmentId);
    used = true;
    return environmentId;
  };
  return {
    recorder: {
      get uri() {
        return `blob:${readEnvironmentId()}`;
      },
      prepareToRecordAsync: async () => {
        mocks.microphoneRequests.push(use());
      },
      record() {},
      stop: async () => {},
    },
    transcriber: {
      prepare: async () => {
        const environmentId = use();
        mocks.recordingOptions.push(input.getTranscriptionOptions());
        return {
          locale: "en",
          transcribe: async () => {
            mocks.transcribeCalls.push(
              input.cloudProvider
                ? `${[input.cloudProvider, (input as { cloudModel?: string }).cloudModel].filter(Boolean).join(":")} via ${environmentId}`
                : environmentId,
            );
            const next = mocks.transcripts.shift() ?? "dictated";
            if (next instanceof Error) throw next;
            return next;
          },
        };
      },
    },
    cancelRecording() {},
    deleteRecording() {},
  };
}

const THREAD_ENV = "thread-env";

function setup(options: { readonly destination?: string | null } = {}) {
  mocks.settings = {};
  setDestination(options.destination ?? null);
  if (!options.destination) localStorage.removeItem("t3code:voice-audio-grant:v1");
  chooseTranscriptCleanup(false);
  mocks.primaryEnvironmentId = "primary-env";
  mocks.connected = new Set(["primary-env", THREAD_ENV, "env-a", "env-b"]);
  mocks.voiceCapable = new Set(["primary-env", THREAD_ENV, "env-a", "env-b"]);
  mocks.cloudVoiceCapable.clear();
  mocks.canDictate = new Set(mocks.voiceCapable);
  mocks.prepared.clear();
  mocks.statusRequests = [];
  mocks.statusUnavailable = false;
  mocks.modelState = "ready";
  mocks.statusTier = "accelerated";
  mocks.statusModelId = "test-model";
  mocks.models = [];
  mocks.catalogOffline = false;
  mocks.download.mockReset();
  mocks.selected = [];
  mocks.selectionFails = false;
  mocks.platforms = [];
  mocks.microphoneRequests = [];
  mocks.transcribeCalls = [];
  mocks.cleanupCalls = [];
  mocks.cleanupDraft.mockClear();
  mocks.cleanupOptions = [];
  mocks.recordingOptions = [];
  mocks.projectWords = {};
  mocks.transcripts = [];
  mocks.committed.mockClear();
  mocks.draft = "";
  mocks.appleSpeech = false;
  mocks.storedDraft = "";
  mocks.reported = [];
  mocks.phases = new Map();
}

function setDestination(environmentId: string | null) {
  chooseAudioDestination(
    environmentId ? { kind: "environment", environmentId: environmentId as EnvironmentId } : null,
  );
}

function Probe(props: {
  readonly projectId?: string;
  readonly projectName?: string;
  readonly cleanup?: boolean;
  readonly ownerKey?: string;
  readonly persistent?: boolean;
  readonly attachStoredAudio?: VoiceInputPersistentDraft["attachStoredAudio"];
  readonly acceptsAudio?: boolean;
  readonly showMicrophone?: boolean;
}) {
  const value = useEnvironmentSpeechInput({
    environmentId: THREAD_ENV as EnvironmentId,
    projectId: props.projectId as ProjectId | undefined,
    projectName: props.projectName,
    cleanup: props.cleanup,
    ownerKey: props.ownerKey ?? "draft",
    acceptsAudio: props.acceptsAudio === true,
    attachAudio: mocks.committed,
    persistentDraft: props.persistent
      ? {
          readStoredText: () => mocks.storedDraft,
          attachStoredAudio: props.attachStoredAudio,
          commitStoredText: (text) => {
            mocks.storedDraft = text;
          },
          open: () => {},
        }
      : undefined,
    readDraft: () => ({
      text: mocks.draft,
      selection: { start: mocks.draft.length, end: mocks.draft.length },
    }),
    commitDraft: mocks.committed,
  });
  useLayoutEffect(() => {
    mocks.voice = value;
    mocks.renders++;
  });
  if (props.showMicrophone)
    return value.unavailable ? (
      <ComposerSpeechUnavailableButton unavailable={value.unavailable} />
    ) : null;
  return null;
}

function expectNoAudioSent() {
  expect(mocks.platforms).toEqual([]);
  expect(mocks.microphoneRequests).toEqual([]);
  expect(mocks.transcribeCalls).toEqual([]);
  expect(mocks.statusRequests).toEqual([]);
}

it("dictates to the host the draft's thread runs on when no destination was chosen", async () => {
  setup();
  await using _screen = await render(<Probe />);
  expect(mocks.voice.available).toBe(true);
  let started: Promise<void> | undefined;
  await act(() => {
    started = mocks.voice.start();
  });
  await vi.waitFor(() => expect(mocks.voice.state.phase).toBe("recording"));
  await started;
  expect(mocks.voice.transcriptionEnvironmentId).toBe(THREAD_ENV);
  expect(JSON.parse(localStorage.getItem("t3code:voice-audio-grant:v1")!)).toMatchObject({
    destination: { kind: "environment", environmentId: THREAD_ENV },
  });
});

it("keeps an explicit off choice off and sends no audio", async () => {
  setup();
  chooseAudioDestination(null);
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  expectNoAudioSent();
  expect(mocks.voice.state.phase).toBe("idle");
});

it("opens destination setup instead when the thread's host cannot transcribe", async () => {
  setup();
  mocks.voiceCapable.delete(THREAD_ENV);
  await using screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  expect(screen.router?.state.location).toMatchObject({
    pathname: "/settings/voice",
    hash: "voice-transcription-destination",
  });
  expectNoAudioSent();
  expect(localStorage.getItem("t3code:voice-audio-grant:v1")).toBeNull();
});

it.each([true])(
  "sends audio with silence filtering %s only to the chosen environment",
  async (speechSilenceFiltering) => {
    setup({ destination: "env-a" });
    mocks.settings = { speechSilenceFiltering };
    await using _screen = await render(<Probe />);
    expect(mocks.voice.transcriptionEnvironmentId).toBe("env-a");
    await act(() => mocks.voice.start());
    expect(mocks.voice.state.phase).toBe("recording");
    await act(() => mocks.voice.stop());
    expect(
      new Set([...mocks.platforms, ...mocks.microphoneRequests, ...mocks.transcribeCalls]),
    ).toEqual(new Set(["env-a"]));
    expect(mocks.statusRequests.every((id) => id === "env-a")).toBe(true);
    expect(mocks.recordingOptions[0]?.speechSilenceFiltering).toBe(speechSilenceFiltering);
    // Cleanup is a separate opt-in and stays off by default.
    expect(mocks.cleanupCalls).toEqual([]);
    expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("dictated", expect.anything());
  },
);

it.each([
  ["is disconnected", () => mocks.connected.delete("env-a")],
  ["cannot operate", () => mocks.canDictate.delete("env-a")],
])(
  "does not fall back to another environment when the chosen one %s",
  async (_, breakDestination) => {
    setup({ destination: "env-a" });
    breakDestination();
    await using _screen = await render(<Probe />);
    await act(() => mocks.voice.start());
    expectNoAudioSent();
    expect(mocks.voice.available).toBe(false);
  },
);

// The draft lives on a second, remotely added environment while audio goes elsewhere: the
// microphone must stay on screen and name why it cannot record, never vanish.
it.each([
  [
    "the chosen environment is not in this window",
    "environment-missing",
    () => mocks.connected.delete("env-a"),
  ],
  [
    "this connection may not operate there",
    "no-permission",
    () => mocks.canDictate.delete("env-a"),
  ],
  [
    "the chosen environment cannot transcribe",
    "environment-unsupported",
    () => mocks.voiceCapable.delete("env-a"),
  ],
])(
  "keeps the microphone with a reason when %s, choosing another destination over the field",
  async (_, reason, breakDestination) => {
    setup({ destination: "env-a" });
    breakDestination();
    await using screen = await render(<Probe showMicrophone />);
    const before = screen.router?.state.location.pathname;
    expect(mocks.voice.available).toBe(false);
    expect(mocks.voice.unavailable?.reason).toBe(reason);
    expect(mocks.reported.at(-1)).toEqual([reason, "env-a"]);
    const button = page.getByRole("button", { name: /transcribe/i });
    await expect.element(button).toHaveAttribute("data-voice-unavailable", reason);
    await button.click();
    // The choice opens over the field; a draft typed there is never navigated away from.
    await page.getByRole("button", { name: "env-b" }).click();
    expect(screen.router?.state.location.pathname).toBe(before);
    await expect.element(button).not.toBeInTheDocument();
    expect(mocks.voice.available).toBe(true);
    expect(mocks.voice.transcriptionEnvironmentId).toBe("env-b");
    // Choosing prepares the new destination; nothing records until the person starts.
    expect(mocks.microphoneRequests).toEqual([]);
    expect(mocks.transcribeCalls).toEqual([]);
  },
);

it("keeps a setup button when voice is off without starting a recording", async () => {
  setup({ destination: "env-a" });
  setDestination(null);
  await using _screen = await render(<Probe showMicrophone />);
  expect(mocks.voice.available).toBe(false);
  const button = page.getByRole("button", { name: /transcribe/i });
  await expect.element(button).toHaveAttribute("data-voice-unavailable", "off");
  await button.click();
  await page.getByRole("button", { name: "env-b" }).click();
  expect(mocks.voice.available).toBe(true);
  expect(mocks.microphoneRequests).toEqual([]);
  expect(mocks.reported.filter(([reason]) => reason !== null)).toEqual([]);
});

it.each([
  [true, /browser.*record/i],
  [false, /secure address/i],
] as const)(
  "explains missing browser audio support with secure context %s",
  async (secure, name) => {
    using _context = stubGlobal("isSecureContext", secure);
    setup({ destination: "env-a" });
    using _worklet = stubGlobal("AudioWorkletNode", undefined);
    await using _screen = await render(<Probe showMicrophone />);
    expect(mocks.voice.unavailable?.reason).toBe("browser");
    await expect
      .element(page.getByRole("button", { name }))
      .toHaveAttribute("data-voice-unavailable", "browser");
  },
);

it("waits for a reconnecting destination to settle before calling it offline", async () => {
  using _timers = fakeTimers();
  setup({ destination: "env-a" });
  mocks.connected.delete("env-a");
  mocks.phases.set("env-a", "reconnecting");
  await using _screen = await render(<Probe showMicrophone />);
  await expect
    .element(page.getByRole("button", { name: /transcribe/i }))
    .toHaveAttribute("data-voice-unavailable", "connecting");
  expect(mocks.reported.filter(([reason]) => reason !== null)).toEqual([]);
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(mocks.voice.unavailable?.reason).toBe("environment-offline");
  expect(mocks.reported.at(-1)).toEqual(["environment-offline", "env-a"]);
});

it.each([["revoked", null]])(
  "abandons an in-progress recording when consent is %s",
  async (_, next) => {
    setup({ destination: "env-a" });
    await using screen = await render(<Probe />);
    await act(() => mocks.voice.start());
    expect(mocks.voice.state.phase).toBe("recording");
    setDestination(next);
    await screen.rerender(<Probe />);
    if (next === null) expect(mocks.voice.available).toBe(false);
    expect(mocks.voice.state.phase).toBe("idle");
    await act(() => mocks.voice.stop());
    expect(mocks.transcribeCalls).toEqual([]);
    expect(mocks.committed).not.toHaveBeenCalled();
  },
);

it.each([true])(
  "transcribes on this Mac with Apple Speech, never an environment, when available is %s",
  async (available) => {
    setup();
    mocks.appleSpeech = available;
    chooseAudioDestination({ kind: "device" });
    await using _screen = await render(<Probe />);
    expect(mocks.voice.transcriptionEnvironmentId).toBeNull();
    expect(mocks.voice.available).toBe(available);
    await act(() => mocks.voice.start());
    if (!available) {
      expectNoAudioSent();
      return;
    }
    await act(() => mocks.voice.stop());
    expect(new Set([...mocks.platforms, ...mocks.transcribeCalls])).toEqual(
      new Set(["apple-speech"]),
    );
    expect(mocks.statusRequests).toEqual([]);
    expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("dictated", expect.anything());
  },
);

it.each([["a stored thread draft keeps recording into it", true, false]])(
  "when the editor switches owner mid-recording, %s",
  async (_name, persistent, onDevice) => {
    setup({ destination: "env-a" });
    if (onDevice) {
      mocks.appleSpeech = true;
      chooseAudioDestination({ kind: "device" });
    }
    mocks.storedDraft = "Earlier text";
    const view = (ownerKey: string) => (
      <>
        <Probe ownerKey={ownerKey} persistent={persistent} />
        <GlobalVoiceInputIndicator />
      </>
    );
    await using screen = await render(view("thread-a"));
    await act(() => mocks.voice.start());
    expect(mocks.voice.state.phase).toBe("recording");
    // The indicator stays away while the recording's own editor is on screen.
    expect(page.getByRole("button", { name: "Stop voice input" }).query()).toBeNull();

    await screen.rerender(view("thread-b"));
    // One microphone: thread-b cannot start its own recording while thread-a's runs.
    expect(mocks.voice.available).toBe(!persistent);
    if (!persistent) {
      await expect
        .element(page.getByRole("button", { name: "Stop voice input" }))
        .not.toBeInTheDocument();
      expect(mocks.transcribeCalls).toEqual([]);
      expect(mocks.storedDraft).toBe("Earlier text");
      return;
    }
    await page.getByRole("button", { name: "Stop voice input" }).click();

    await vi.waitFor(() => expect(mocks.storedDraft).toBe("Earlier text dictated"));
    expect(mocks.transcribeCalls).toEqual([onDevice ? "apple-speech" : "env-a"]);
    expect(mocks.committed).not.toHaveBeenCalled();
  },
);

it("revokes across windows even before the storage event and survives stale preference writes", async () => {
  setup({ destination: "env-a" });
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  const other = document.createElement("iframe");
  document.body.append(other);
  try {
    const storage = other.contentWindow!.localStorage;
    const key = "t3code:voice-audio-grant:v1";
    const grant = JSON.parse(storage.getItem(key)!) as { id: string };
    const canSend = bindAudioGrant(grant.id);
    expect(canSend()).toBe(true);
    const saved = pendingCloudAudioChoice({
      kind: "cloud",
      provider: "openai",
      environmentId: EnvironmentId.make("env-a"),
    });
    expect(canSend()).toBe(true);
    storage.removeItem(key);
    saved();
    expect(storage.getItem(key)).toBeNull();
    expect(canSend()).toBe(false);
    writeBrowserClientSettings({ ...DEFAULT_CLIENT_SETTINGS, wordWrap: false });
    await vi.waitFor(() => expect(mocks.voice.transcriptionEnvironmentId).toBeNull());
    expect(mocks.voice.state.phase).toBe("idle");
    await act(() => mocks.voice.stop());
    expect(mocks.transcribeCalls).toEqual([]);
    setDestination("env-a");
    expect(canSend()).toBe(false);
  } finally {
    other.remove();
  }
});

it("sends audio to OpenRouter only under a device grant naming the exact model", async () => {
  setup();
  mocks.cloudVoiceCapable.add("env-b");
  const key = "t3code:voice-audio-grant:v1";
  const destination = { kind: "cloud", environmentId: "env-b", provider: "openrouter" };
  window.localStorage.setItem(key, JSON.stringify({ id: "no-model", destination }));
  {
    await using _screen = await render(<Probe />);
    await act(() => mocks.voice.start());
    expectNoAudioSent();
  }
  const model = "acme/transcribe-1";
  window.localStorage.setItem(
    key,
    JSON.stringify({ id: "model", destination: { ...destination, model } }),
  );
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.transcribeCalls).toEqual([`openrouter:${model} via env-b`]);
  expect(mocks.statusRequests).toEqual([]);
});

it("cleans text on a cloud-only draft environment only while cleanup is separately enabled", async () => {
  setup({ destination: "env-a" });
  mocks.voiceCapable.delete(THREAD_ENV);
  mocks.cloudVoiceCapable.add(THREAD_ENV);
  chooseTranscriptCleanup(true);
  const nearby = "x".repeat(1_024);
  mocks.draft = "unrelated private paragraph " + nearby;
  await using screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.transcribeCalls).toEqual(["env-a"]);
  expect(mocks.cleanupCalls).toEqual([THREAD_ENV]);
  expect(mocks.cleanupDraft).toHaveBeenCalledExactlyOnceWith({
    text: nearby,
    selection: { start: nearby.length, end: nearby.length },
  });
  expect(mocks.committed).toHaveBeenCalledExactlyOnceWith(
    mocks.draft + " Cleaned dictated",
    expect.anything(),
  );

  await act(() => mocks.voice.start());
  chooseTranscriptCleanup(false);
  await screen.rerender(<Probe />);
  await act(() => mocks.voice.stop());
  expect(mocks.cleanupCalls).toHaveLength(1);
});

it("keeps a raw recording when the transcription connection changes", async () => {
  setup({ destination: "env-a" });
  const key = "t3code:voice-raw-audio:v1";
  localStorage.setItem(key, "true");
  try {
    await using screen = await render(<Probe acceptsAudio />);
    await act(() => mocks.voice.start());
    expect(mocks.voice.state.phase).toBe("recording");
    mocks.connected.delete("env-a");
    await screen.rerender(<Probe acceptsAudio />);
    expect(mocks.voice.state.phase).toBe("recording");
    mocks.connected.add("env-a");
    mocks.prepared.delete("env-a");
    await screen.rerender(<Probe acceptsAudio />);
    expect(mocks.voice.state.phase).toBe("recording");
    using _fetch = stubGlobal("fetch", async () => {
      throw new Error("Recording unavailable");
    });
    await act(() => mocks.voice.stop());
    expect(mocks.voice.state.errorCode).toBe("finish-failed");
    expect(mocks.transcribeCalls).toEqual([]);
    setDestination("env-b");
    await screen.rerender(<Probe />);
    expect(mocks.voice.state.phase).toBe("error");
    await act(() => mocks.voice.start());
    await act(() => mocks.voice.stop());
    expect(mocks.transcribeCalls).toEqual(["env-b"]);
  } finally {
    localStorage.removeItem(key);
  }
});

it("does not re-render the recording editor for microphone levels", async () => {
  setup({ destination: THREAD_ENV });
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  const renders = mocks.renders;
  expect(mocks.onLevel).toBeDefined();
  await act(() => {
    for (let tick = 0; tick < 5; tick++) mocks.onLevel?.(tick / 5);
  });
  expect(mocks.renders).toBe(renders);
});

it("retries the saved dictation after switching to an audio model", async () => {
  setup({ destination: "env-a" });
  mocks.transcripts = [new Error("Offline"), "recovered"];
  const key = "t3code:voice-raw-audio:v1";
  localStorage.setItem(key, "true");
  try {
    await using screen = await render(<Probe />);
    await act(() => mocks.voice.start());
    await act(() => mocks.voice.stop());
    expect(mocks.voice.state.errorCode).toBe("transcription-failed");
    await screen.rerender(<Probe acceptsAudio />);
    await act(() => mocks.voice.start());
    expect(mocks.microphoneRequests).toHaveLength(1);
    expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("recovered", expect.anything());
    expect(mocks.voice.rawAudio).toBe(true);
  } finally {
    localStorage.removeItem(key);
  }
});

it("delivers a queued submission for a persistent draft after switching owners", async () => {
  setup({ destination: "env-a" });
  const staleSubmit = vi.fn();
  const submit = vi.fn();
  await using screen = await render(<Probe ownerKey="thread-a" persistent />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  await act(async () => {
    mocks.voice.submitAfterDictation(staleSubmit);
    mocks.voice.submitAfterDictation(submit);
    await screen.rerender(<Probe ownerKey="thread-b" persistent />);
  });
  await vi.waitFor(() => expect(submit).toHaveBeenCalledExactlyOnceWith("dictated"));
  expect(staleSubmit).not.toHaveBeenCalled();
  expect(mocks.storedDraft).toBe("dictated");
});

it("transcribes a persistent recording on owner switch even when the stored draft is gone", async () => {
  setup({ destination: "env-a" });
  await using screen = await render(<Probe ownerKey="thread-a" persistent />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  mocks.storedDraft = null;
  await screen.rerender(<Probe ownerKey="thread-b" persistent />);
  await vi.waitFor(() => expect(mocks.transcribeCalls).toEqual(["env-a"]));
  expect(mocks.committed).not.toHaveBeenCalled();
});

it.each(["off screen", "remounted during the read"])(
  "attaches a raw recording to its original draft (%s)",
  async (where) => {
    setup({ destination: "env-a" });
    const key = "t3code:voice-raw-audio:v1";
    localStorage.setItem(key, "true");
    try {
      const attachStored = vi.fn();
      const view = (owner: string, instance: number) => (
        <>
          <Probe
            key={instance}
            ownerKey={owner}
            persistent
            acceptsAudio
            attachStoredAudio={(wav) => attachStored(owner, wav)}
          />
          <GlobalVoiceInputIndicator />
        </>
      );
      await using screen = await render(view("original", 1));
      await act(() => mocks.voice.start());
      const read = Promise.withResolvers<void>();
      const samples = Float32Array.of(0.5, -0.5);
      // The controller first keeps the recording (one fetch) and the handler then reads it
      // (another); a real blob fetch gives each caller its own body, so mirror that.
      using _fetch = stubGlobal("fetch", () =>
        read.promise.then(() => new Response(samples.buffer.slice(0))),
      );
      if (where === "off screen") {
        await screen.rerender(view("other", 1));
        await page.getByRole("button", { name: "Stop voice input" }).click();
      } else {
        await act(() => {
          void mocks.voice.stop();
        });
        await screen.rerender(view("original", 2));
      }
      read.resolve();
      if (where === "off screen") {
        await vi.waitFor(() =>
          expect(attachStored).toHaveBeenCalledExactlyOnceWith(
            "original",
            encodeSpeechWav(samples),
          ),
        );
        expect(mocks.committed).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(mocks.committed).toHaveBeenCalledOnce());
        expect(attachStored).not.toHaveBeenCalled();
      }
    } finally {
      localStorage.removeItem(key);
    }
  },
);

it("does not restore a raw recording to a draft discarded during the read", async () => {
  setup({ destination: "env-a" });
  const key = "t3code:voice-raw-audio:v1";
  localStorage.setItem(key, "true");
  const store = useComposerDraftStore.getState();
  const thread = scopeThreadRef(EnvironmentId.make(THREAD_ENV), ThreadId.make("voice-discard"));
  try {
    const attachStored = vi.fn();
    const view = (ownerKey: string) => (
      <Probe ownerKey={ownerKey} persistent acceptsAudio attachStoredAudio={attachStored} />
    );
    await using screen = await render(view(composerTargetKey(thread)));
    await act(() => mocks.voice.start());
    const read = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    using _fetch = stubGlobal("fetch", () => {
      started.resolve();
      return read.promise;
    });
    const stopping = mocks.voice.stop();
    await started.promise;
    await screen.rerender(view("other"));
    store.setPrompt(thread, "Old draft");
    discardComposerDraft(thread);
    // The thread still exists, and a new draft can start before the old read finishes.
    store.setPrompt(thread, "New draft");
    read.resolve(new Response(Float32Array.of(0.5).buffer));
    await stopping;
    expect(attachStored).not.toHaveBeenCalled();
    expect(mocks.committed).not.toHaveBeenCalled();
  } finally {
    localStorage.removeItem(key);
    store.clearComposerContent(thread);
  }
});

it("keeps a raw recording in its thread draft while a question prompt takes the composer", async () => {
  setup({ destination: "env-a" });
  const key = "t3code:voice-raw-audio:v1";
  localStorage.setItem(key, "true");
  try {
    // ChatComposer switches the owner to the question and turns raw audio off while a prompt is open.
    await using screen = await render(<Probe ownerKey="thread-draft" persistent acceptsAudio />);
    await act(() => mocks.voice.start());
    expect(mocks.voice.state.phase).toBe("recording");
    await screen.rerender(<Probe ownerKey="question:request-1:q1" persistent />);
    expect(mocks.committed).not.toHaveBeenCalled();
    await screen.rerender(<Probe ownerKey="thread-draft" persistent acceptsAudio />);
    expect(mocks.voice.state.phase).toBe("recording");
    using _fetch = stubGlobal("fetch", async () => new Response(new Float32Array(160).buffer));
    await act(() => mocks.voice.stop());
    await vi.waitFor(() => expect(mocks.committed).toHaveBeenCalledOnce());
    expect(mocks.transcribeCalls).toEqual([]);
  } finally {
    localStorage.removeItem(key);
  }
});
