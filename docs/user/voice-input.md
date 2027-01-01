# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.

On web and desktop, on first use the microphone uses the computer you are using when T3 Code runs there (the desktop app, or a browser on `localhost`), otherwise the thread's host if it can transcribe; your audio stays with that environment. On mobile, first use may download a speech model, then works offline. On macOS 26+ desktop, Apple Speech has no silence filtering or filler removal, and the dictionary applies only with cleanup enabled.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.

## Transcription models

An environment that transcribes has no setup step. The first time you dictate and it has no model, it installs Parakeet Ultra (740 MB, English, German and 23 more languages, language detected automatically) by itself. You keep recording while it downloads, the status shows how far it is, and the text appears once the model is ready. The download is checked against a pinned checksum. If the environment has no room, it installs a smaller model instead; if the download fails, the message names why (offline, no disk space, failed checksum), and pressing the microphone again retries.
