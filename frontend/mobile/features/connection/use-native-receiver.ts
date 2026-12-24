import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useDeviceProfileStore } from "@shared/stores/device-profile-store";
import type { JoinMethod } from "@shared/bindings/tauri";
import type { NativeReceiverEvent } from "@shared/types/signaling";
import type { QrPairingPayload } from "@shared/types/stream";
import { setAndroidPlaybackPaused, startNativeReceiver, stopNativeReceiver } from "@shared/utils/api";
import { logError } from "@shared/utils/logger";

export type ReceiverStatus = "idle" | "waiting" | "connecting" | "listening" | "denied" | "ended";

export type Desktop = {
  payload: QrPairingPayload;
  method: JoinMethod;
  /** Unknown for a scanned computer that is not on this Wi-Fi. */
  name: string | null;
};

/** Follows the native receiver, which owns the connection and the audio. */
export function useNativeReceiver() {
  const [status, setStatus] = useState<ReceiverStatus>("idle");
  const [desktop, setDesktop] = useState<Desktop | null>(null);
  const [message, setMessage] = useState("");
  const [isPlaying, setIsPlaying] = useState(false);
  const [delayMs, setDelayMs] = useState<number | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  // Ten updates a second belong to the wave alone, not to React.
  const levelsRef = useRef<readonly number[]>([]);
  const deviceId = useDeviceProfileStore((state) => state.profiles.android.deviceId);
  const finalReceiverName = useDeviceProfileStore((state) => state.finalReceiverName);

  useEffect(() => {
    const unlisten = listen<NativeReceiverEvent>("native-receiver-event", ({ payload: event }) => {
      switch (event.kind) {
        case "waveform":
          levelsRef.current = event.levels.map((level) => level ?? 0);
          return;
        case "delay":
          setDelayMs(event.latencyMs);
          return;
        case "playback":
          setIsPlaying(event.isPlaying);
          return;
        case "waiting":
        case "connecting":
          setDelayMs(null);
          setStatus(event.kind);
          return;
        case "connected":
          setStatus("listening");
          return;
        case "denied":
          setStatus("denied");
          return;
        case "error":
        case "closed":
          setMessage(event.message);
          setStatus("ended");
      }
    });
    return () => {
      void unlisten.then((stopListening) => stopListening());
    };
  }, []);

  const connect = useCallback(async (next: Desktop) => {
    setDesktop(next);
    setStatus("connecting");
    setIsPlaying(false);
    setDelayMs(null);
    levelsRef.current = [];
    try {
      await startNativeReceiver(next.payload, { deviceId, deviceName: finalReceiverName("android"), method: next.method });
    } catch (error) {
      void logError("Native receiver start failed", error);
      setMessage("eko could not start listening.");
      setStatus("ended");
    }
  }, [deviceId, finalReceiverName]);

  const runControl = useCallback(async (failure: string, action: () => Promise<unknown>) => {
    setIsBusy(true);
    try {
      await action();
    } catch (error) {
      void logError(failure, error);
      toast.error(failure);
    } finally {
      setIsBusy(false);
    }
  }, []);

  const disconnect = useCallback(() => runControl("Could not disconnect. Try again.", async () => {
    await stopNativeReceiver();
    setStatus("idle");
  }), [runControl]);

  const togglePlayback = useCallback(() => runControl("Could not change playback. Try again.", async () => {
    await setAndroidPlaybackPaused(isPlaying);
    setIsPlaying(!isPlaying);
  }), [isPlaying, runControl]);

  return { status, desktop, message, isPlaying, delayMs, isBusy, levelsRef, connect, disconnect, togglePlayback };
}
