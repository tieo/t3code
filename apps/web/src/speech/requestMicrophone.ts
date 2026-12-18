export async function requestMicrophone(
  microphoneId: string,
  signal?: AbortSignal,
  echoCancellation = false,
): Promise<MediaStream> {
  const audio = (deviceId: string): MediaTrackConstraints | true =>
    deviceId || echoCancellation
      ? {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          ...(echoCancellation ? { echoCancellation: { exact: true } } : {}),
        }
      : true;
  const open = async () => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: audio(microphoneId) });
    } catch (error) {
      const name = typeof error === "object" && error !== null && "name" in error ? error.name : "";
      if (!microphoneId || (name !== "OverconstrainedError" && name !== "NotFoundError"))
        throw error;
      signal?.throwIfAborted();
      stream = await navigator.mediaDevices.getUserMedia({ audio: audio("") });
    }
    if (signal?.aborted) {
      stream.getTracks().forEach((track) => track.stop());
      signal.throwIfAborted();
    }
    return stream;
  };
  try {
    return await open();
  } catch (error) {
    const desktop = window.desktopBridge;
    if (
      signal?.aborted ||
      !(error instanceof DOMException) ||
      (error.name !== "NotFoundError" && error.name !== "NotReadableError") ||
      desktop?.getClientPlatform() !== "linux" ||
      !(await desktop.restartAudioService?.().catch(() => false))
    )
      throw error;
    signal?.throwIfAborted();
    return open();
  }
}
