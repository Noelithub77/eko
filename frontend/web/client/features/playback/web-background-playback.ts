import { useEffect, useRef } from "react";
import ekoLogoUrl from "../../../../../rust/icons/icon.png";

type WebBackgroundPlaybackInput = {
  /** True from the first request until the user or the desktop ends the session, reconnects included. */
  isActive: boolean;
  isPlaying: boolean;
  onPlay: () => void;
  onPause: () => void;
  onStop: () => void;
  onWake: () => void;
};

/** Lock-screen controls, and a wake-up check for everything a sleeping page may have missed. */
export function useWebBackgroundPlayback(input: WebBackgroundPlaybackInput): void {
  const latestInputRef = useRef(input);
  useEffect(() => { latestInputRef.current = input; }, [input]);

  useEffect(() => {
    if (!input.isActive) return;
    setAudioSessionType("playback");
    showLiveMetadata();
    return () => {
      setAudioSessionType("auto");
      if ("mediaSession" in navigator) navigator.mediaSession.metadata = null;
    };
  }, [input.isActive]);

  useEffect(() => {
    if ("mediaSession" in navigator) {
      navigator.mediaSession.playbackState = input.isActive ? input.isPlaying ? "playing" : "paused" : "none";
    }
  }, [input.isActive, input.isPlaying]);

  useEffect(() => {
    setMediaActionHandler("play", () => latestInputRef.current.onPlay());
    setMediaActionHandler("pause", () => latestInputRef.current.onPause());
    setMediaActionHandler("stop", () => latestInputRef.current.onStop());
    return () => {
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "none";
      setMediaActionHandler("play", null);
      setMediaActionHandler("pause", null);
      setMediaActionHandler("stop", null);
    };
  }, []);

  useEffect(() => {
    const wake = (): void => {
      if (latestInputRef.current.isActive) latestInputRef.current.onWake();
    };
    const onVisible = (): void => {
      if (document.visibilityState === "visible") wake();
    };
    document.addEventListener("visibilitychange", onVisible);
    document.addEventListener("resume", wake);
    window.addEventListener("pageshow", wake);
    window.addEventListener("online", wake);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      document.removeEventListener("resume", wake);
      window.removeEventListener("pageshow", wake);
      window.removeEventListener("online", wake);
    };
  }, []);
}

function showLiveMetadata(): void {
  if (!("mediaSession" in navigator)) return;
  if (typeof MediaMetadata !== "undefined") {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: "eko audio stream",
      artist: "eko",
      artwork: [{ src: ekoLogoUrl, sizes: "512x512", type: "image/png" }],
    });
  }
  try {
    // Without this the notification shows the silent loop's progress bar.
    navigator.mediaSession.setPositionState({ duration: Infinity, playbackRate: 1, position: 0 });
  } catch {
    // Live position is optional; playback does not depend on it.
  }
}

function setAudioSessionType(type: "auto" | "playback"): void {
  if (!("audioSession" in navigator)) return;
  const session = navigator.audioSession;
  if (typeof session !== "object" || session === null || !("type" in session)) return;
  try {
    session.type = type;
  } catch {
    // Experimental Audio Session support can reject an otherwise valid request.
  }
}

function setMediaActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null): void {
  if (!("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.setActionHandler(action, handler);
  } catch {
    // Some browsers expose Media Session but not every action.
  }
}
