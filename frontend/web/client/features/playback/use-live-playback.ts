import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createBackgroundAnchor, type BackgroundAnchor } from "./background-anchor";

export type LivePlayback = {
  audioRef: RefObject<HTMLAudioElement | null>;
  isPlaying: boolean;
  /** The browser wants a tap before it makes a sound. */
  needsTap: boolean;
  attach: (stream: MediaStream) => void;
  play: () => void;
  pause: () => void;
  /** Restarts stopped audio without overriding a user pause or a system interruption. */
  resume: () => void;
  release: () => void;
  onElementPlaying: () => void;
  onElementStopped: () => void;
};

/** Owns the audio element: what the user wants, what the system allows, and what is attached. */
export function useLivePlayback(onBlocked: (error: unknown) => void): LivePlayback {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const anchorRef = useRef<BackgroundAnchor | null>(null);
  const wantedRef = useRef(false);
  const interruptedRef = useRef(false);
  const onBlockedRef = useRef(onBlocked);
  const [isPlaying, setIsPlaying] = useState(false);
  const [needsTap, setNeedsTap] = useState(false);
  useEffect(() => { onBlockedRef.current = onBlocked; }, [onBlocked]);

  const isAudible = useCallback(() => wantedRef.current && !interruptedRef.current, []);

  const apply = useCallback(() => {
    const audio = audioRef.current;
    const stream = streamRef.current;
    if (!audio || !stream) return;
    // A paused receiver keeps consuming live audio silently, so Play never resumes an old queue.
    audio.muted = !isAudible();
    if (audio.srcObject !== stream) audio.srcObject = stream;
    else if (!audio.paused) {
      setIsPlaying(isAudible());
      return;
    }
    void audio.play().then(() => {
      setIsPlaying(isAudible());
      setNeedsTap(false);
    }).catch((error: unknown) => {
      if (audio.srcObject !== stream || !isAudible()) return;
      setIsPlaying(false);
      if (error instanceof DOMException && error.name === "NotAllowedError") setNeedsTap(true);
      else onBlockedRef.current(error);
    });
  }, [isAudible]);

  const anchor = useCallback(() => {
    anchorRef.current ??= createBackgroundAnchor({
      onInterrupted: () => { interruptedRef.current = true; apply(); },
      onResumed: () => { interruptedRef.current = false; apply(); },
    });
    return anchorRef.current;
  }, [apply]);

  const play = useCallback(() => {
    wantedRef.current = true;
    interruptedRef.current = false;
    anchor().start();
    apply();
  }, [anchor, apply]);

  const pause = useCallback(() => {
    wantedRef.current = false;
    anchor().stop();
    if (audioRef.current) audioRef.current.muted = true;
    setIsPlaying(false);
  }, [anchor]);

  const attach = useCallback((stream: MediaStream) => {
    streamRef.current = stream;
    apply();
  }, [apply]);

  const resume = useCallback(() => {
    if (!wantedRef.current || !systemAllowsPlayback(interruptedRef.current)) return;
    if (interruptedRef.current || audioRef.current?.paused) play();
  }, [play]);

  const release = useCallback(() => {
    pause();
    interruptedRef.current = false;
    streamRef.current = null;
    setNeedsTap(false);
    if (!audioRef.current) return;
    audioRef.current.pause();
    audioRef.current.srcObject = null;
  }, [pause]);

  useEffect(() => () => anchorRef.current?.stop(), []);

  // The first tap anywhere unlocks sound, even while the computer has not answered yet.
  useEffect(() => {
    const unlock = () => { if (isAudible()) play(); };
    document.addEventListener("click", unlock, { once: true });
    return () => document.removeEventListener("click", unlock);
  }, [isAudible, play]);

  const onElementPlaying = useCallback(() => setIsPlaying(isAudible()), [isAudible]);
  const onElementStopped = useCallback(() => setIsPlaying(false), []);

  return { audioRef, isPlaying, needsTap, attach, play, pause, resume, release, onElementPlaying, onElementStopped };
}

/** Safari reports when an interruption ends. Elsewhere the anchor resuming is the signal. */
function systemAllowsPlayback(interrupted: boolean): boolean {
  if (!("audioSession" in navigator)) return !interrupted;
  const session = navigator.audioSession;
  if (typeof session !== "object" || session === null || !("state" in session)) return !interrupted;
  return session.state !== "interrupted";
}
