import { useGT } from "gt-react";
import { LaptopIcon, MonitorIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import { useEnvironments } from "../state/environments";
import { useAppleSpeechLocales } from "./appleSpeech";
import { APPLE_SPEECH_LABEL } from "./useEnvironmentSpeechInput";
import { chooseAudioDestination, useAudioChoice } from "./voiceConsent";

/**
 * The transcription destinations this window can use right now, chosen without leaving the
 * field. Cloud providers need their own consent and keys, so they stay in Voice settings.
 */
export function VoiceDestinationQuickPick() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const appleSpeech = useAppleSpeechLocales().length > 0;
  const choice = useAudioChoice();
  const current =
    choice !== null && choice !== "off" && choice.destination.kind === "environment"
      ? choice.destination.environmentId
      : null;
  const usable = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.voiceTranscription === true &&
      environment.environmentId !== current,
  );
  if (usable.length === 0 && !appleSpeech) {
    return (
      <p className="text-muted-foreground text-sm">
        {gt`No connected environment can transcribe right now.`}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-1" role="group" aria-label={gt`Transcribe with`}>
      {appleSpeech ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="justify-start"
          onClick={() => chooseAudioDestination({ kind: "device" })}
        >
          <LaptopIcon aria-hidden />
          {APPLE_SPEECH_LABEL}
        </Button>
      ) : null}
      {usable.map((environment) => (
        <Button
          key={environment.environmentId}
          type="button"
          variant="ghost"
          size="sm"
          className="justify-start"
          onClick={() =>
            chooseAudioDestination({
              kind: "environment",
              environmentId: environment.environmentId,
            })
          }
        >
          <MonitorIcon aria-hidden />
          <span className="truncate">{environment.label}</span>
        </Button>
      ))}
    </div>
  );
}
