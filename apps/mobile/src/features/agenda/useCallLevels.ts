import { useEffect, useState } from "react";
import { appAtomRegistry } from "../../state/atom-registry";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";

const SILENT: readonly number[] = [];
const SAMPLE_MS = 100;

/** The microphone's eight levels while the call listens; empty otherwise, so nothing moves without sound. */
export function useCallLevels(listening: boolean) {
  const [levels, setLevels] = useState<readonly number[]>(SILENT);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- samples the recorder's level meter, which lives outside React, while the call listens
  useEffect(() => {
    if (!listening) {
      setLevels(SILENT);
      return;
    }
    const { audioLevels } = appAtomRegistry.get(voiceInputAtom);
    const timer = setInterval(() => setLevels([...audioLevels.get()]), SAMPLE_MS);
    return () => clearInterval(timer);
  }, [listening]);
  return levels;
}
