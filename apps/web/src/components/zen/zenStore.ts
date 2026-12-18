import { create } from "zustand";

import { randomUUID } from "~/lib/utils";
import {
  zenMachine,
  zenReduce,
  type ZenEffect,
  type ZenEvent,
  type ZenMachine,
} from "./zenMachine";

interface ZenState {
  readonly machine: ZenMachine;
}

// Names this window's sends and entries, so it keeps trying its own while other windows wait
// them out, and takes back only what it queued.
const WINDOW_ID: string = randomUUID();

/**
 * Whether what the user gives while a machine is unreachable waits on this device, and a closing
 * page hands what it has not stored to the next. Off, Zen offers nothing while a machine is
 * unreachable.
 */
export const ZEN_OFFLINE = true;

/** Module state, so a trip to a thread and back finds Zen as it was left. */
export const useZenStore = create<ZenState>(() => ({
  machine: zenMachine(WINDOW_ID, { offline: ZEN_OFFLINE }),
}));

let runner: ((effect: ZenEffect) => void) | null = null;
let waiting: ZenEffect[] = [];

/** Runs one event through Zen's machine and hands what it returned to the effect runner. */
export function dispatchZen(event: ZenEvent) {
  const { state, effects } = zenReduce(useZenStore.getState().machine, event, {
    now: Date.now(),
    newId: randomUUID,
  });
  useZenStore.setState({ machine: state });
  for (const effect of effects) {
    if (runner === null) waiting.push(effect);
    else runner(effect);
  }
}

/** Registers the one runner of Zen's effects; effects returned before it registered run now. */
export function setZenRunner(run: (effect: ZenEffect) => void) {
  runner = run;
  const queued = waiting;
  waiting = [];
  for (const effect of queued) run(effect);
  return () => {
    if (runner === run) runner = null;
  };
}
