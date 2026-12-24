import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@shared/components/ui/button";
import { Toaster } from "@shared/components/ui/sonner";
import { Spinner } from "@shared/components/ui/spinner";
import { useDeviceProfileStore } from "@shared/stores/device-profile-store";
import { parsePairingSource } from "@shared/utils/pairing-link";
import {
  startWebReceiver,
  type ReceiverState,
  type WebReceiverSession,
} from "@shared/utils/web-signaling-client";
import { AudioWaveVisualizer } from "@shared/components/receiver/AudioWaveVisualizer";
import { ReceiverCard } from "@shared/components/receiver/ReceiverCard";
import { ReceiverLayout } from "@shared/components/receiver/ReceiverLayout";
import type { JoinRequest } from "@shared/types/device";
import { InstallAppBanner } from "./features/install/InstallAppBanner";
import { ConnectionQualityPanel } from "./features/playback/ConnectionQualityPanel";
import type { ConnectionQuality } from "@shared/types/connection-quality";
import { createLiveProfiler, type LiveProfiler } from "./features/playback/live-profiler";
import { useWebBackgroundPlayback } from "./features/playback/web-background-playback";
import { useLivePlayback } from "./features/playback/use-live-playback";
import { formatError } from "@shared/utils/logger";

type ReceiverStatus = "idle" | Exclude<ReceiverState, "ended">;

function App() {
  const payload = useMemo(() => parsePairingSource(window.location.href), []);
  const deviceId = useDeviceProfileStore((state) => state.profiles.web.deviceId);
  const deviceName = useDeviceProfileStore((state) => state.profiles.web.name);
  const setReceiverName = useDeviceProfileStore((state) => state.setReceiverName);
  const finalReceiverName = useDeviceProfileStore((state) => state.finalReceiverName);
  const [status, setStatus] = useState<ReceiverStatus>("idle");
  const [peer, setPeer] = useState<RTCPeerConnection | null>(null);
  const [profiler, setProfiler] = useState<LiveProfiler | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const sessionRef = useRef<WebReceiverSession | null>(null);
  const playback = useLivePlayback(showPlaybackBlocked);
  const { audioRef, isPlaying, needsTap, attach, play, pause, resume, release } = playback;

  useEffect(() => {
    if (payload) {
      localStorage.setItem(
        "eko-web-desktop-address",
        `${payload.local.host}:${payload.local.port}`,
      );
    }
  }, [payload]);

  const disconnect = useCallback(() => {
    sessionRef.current?.close();
    sessionRef.current = null;
    release();
    setPeer(null);
    setProfiler(null);
    setStream(null);
    setStatus("idle");
  }, [release]);

  const connect = useCallback(() => {
    if (!payload || sessionRef.current) return;
    toast.dismiss();
    play();
    setStatus("waiting");
    let hasShownRelayWarning = false;
    const session = startWebReceiver(payload, createJoinRequest(deviceId, finalReceiverName("web")), {
      onState: (next) => {
        if (next === "ended") disconnect();
        else setStatus(next);
      },
      onError: (message) => {
        toast.error("Eko connection failed", { description: message, duration: 9000 });
      },
      onConnectionPath: (path) => {
        if (path !== "relay" || hasShownRelayWarning) return;
        hasShownRelayWarning = true;
        toast.warning("Relay may add audio delay", {
          description: "Connect both devices to the same Wi-Fi or one mobile hotspot for a shorter path. The improvement depends on the network.",
          duration: 9000,
        });
      },
      onStream: (nextStream, connection) => {
        setStream(nextStream);
        setPeer(connection);
        attach(nextStream);
      },
    });
    sessionRef.current = session;
    setProfiler(
      createLiveProfiler({
        connectionId: createDeviceId(),
        deviceId,
        payload,
        source: "web",
        sendSample: session.sendProfilerSample,
      }),
    );
  }, [attach, deviceId, disconnect, finalReceiverName, payload, play]);

  // Opening the link is the request. The desktop still decides who may listen.
  useEffect(() => {
    const timer = window.setTimeout(connect);
    return () => {
      window.clearTimeout(timer);
      sessionRef.current?.close();
      sessionRef.current = null;
    };
  }, [connect]);

  const wake = useCallback(() => {
    sessionRef.current?.recover();
    resume();
  }, [resume]);

  const listen = useCallback(() => {
    play();
    // The phone may have cut the connection during a long pause.
    sessionRef.current?.recover();
  }, [play]);

  const writeQuality = useCallback(
    (quality: ConnectionQuality) => {
      profiler?.writeQuality(quality);
    },
    [profiler],
  );

  const hasJoined = status !== "idle";
  const isConnected = status === "connected";

  useWebBackgroundPlayback({
    isActive: hasJoined,
    isPlaying,
    onPause: pause,
    onPlay: listen,
    onStop: disconnect,
    onWake: wake,
  });

  return (
    <>
      <ReceiverLayout label="Web receiver">
        <ReceiverCard deviceName={deviceName} canEditName={hasJoined}
          isConnected={isConnected} isPlaying={isPlaying} hasJoined={hasJoined}
          onNameChange={(name) => setReceiverName("web", name)}
          onNameCommit={() => sessionRef.current?.updateReceiverName(finalReceiverName("web"))}
          onTogglePlay={isPlaying ? pause : listen} onDisconnect={disconnect}
          visualizer={<AudioWaveVisualizer stream={stream} isPlaying={isPlaying} className="absolute inset-0" />}>
            <audio
              ref={audioRef}
              className="hidden"
              playsInline
              preload="auto"
              muted={false}
              onPlaying={playback.onElementPlaying}
              onPause={playback.onElementStopped}
              onEnded={playback.onElementStopped}
            >
              <track kind="captions" label="No captions available" />
            </audio>

            <ConnectionQualityPanel onQuality={writeQuality} peer={isConnected ? peer : null} />

            {hasJoined && !isConnected ? (
              <div className="flex h-11 items-center justify-center gap-2 rounded-md border border-border bg-muted/40 text-sm font-medium text-muted-foreground">
                <Spinner className="size-4" />
                <span>{status === "waiting" ? "Press Allow on your computer" : "Reconnecting"}</span>
              </div>
            ) : isConnected ? (
              needsTap ? <Button className="h-11" onClick={listen}>Tap to listen</Button> : null
            ) : payload ? (
              <Button className="h-11" onClick={connect}>Listen again</Button>
            ) : (
              <p className="text-center text-sm text-muted-foreground">Scan the code on your computer</p>
            )}
        </ReceiverCard>
        <InstallAppBanner />
      </ReceiverLayout>
      <Toaster position="top-center" closeButton expand={false} visibleToasts={3} />
    </>
  );
}

export default App;

function showPlaybackBlocked(error: unknown): void {
  console.warn("[eko] App: audio.play() failed:", error);
  toast.error("Audio playback failed", {
    description: `${formatError(error)} Tap Play to retry browser playback.`,
    duration: 9000,
  });
}

function createJoinRequest(deviceId: string, deviceName: string): JoinRequest {
  return {
    deviceId,
    deviceName,
    method: "qr",
  };
}

function createDeviceId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }

  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
