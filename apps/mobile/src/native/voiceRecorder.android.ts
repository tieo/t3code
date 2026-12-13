import { AudioModule } from "expo-audio";
import { createLiveVoiceRecorder } from "./voiceTranscription.android";

export function createVoiceRecorder(
  options: ConstructorParameters<typeof AudioModule.AudioRecorder>[0],
  destination: "local" | "environment",
) {
  return createLiveVoiceRecorder(destination) ?? new AudioModule.AudioRecorder(options);
}
