import { useEffect, useRef } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Toaster } from "@shared/components/ui/sonner";
import { cn } from "@shared/lib/utils";
import type { DiscoveredHost } from "@shared/types/signaling";
import type { QrPairingPayload } from "@shared/types/stream";
import { initAppLogging } from "@shared/utils/logger";
import { StatusScreen } from "./features/connection/StatusScreen";
import { useNativeReceiver, type Desktop } from "./features/connection/use-native-receiver";
import { NearbyHosts } from "./features/discovery/NearbyHosts";
import { hostKey, useNearbyHosts } from "./features/discovery/use-nearby-hosts";
import { ScanCamera } from "./features/pairing/ScanCamera";
import { ScanCircle } from "./features/pairing/ScanCircle";
import { useQrScanner } from "./features/pairing/use-qr-scanner";
import { ListeningScreen } from "./features/playback/ListeningScreen";
import { useAppUpdate } from "./features/updates/use-app-update";
import { MobileLayout } from "./layouts/MobileLayout";

const PRIVACY_URL = "https://github.com/Noelithub77/eko/blob/main/docs/Privacy_Policy.md";

function App() {
  const receiver = useNativeReceiver();
  const { status, desktop, isBusy, connect } = receiver;
  const name = desktop?.name ?? "your computer";
  const leave = () => void receiver.disconnect();
  const retry = () => { if (desktop) void connect(desktop); };

  useEffect(() => {
    void initAppLogging();
  }, []);

  return (
    <MobileLayout>
      {status === "idle" ? <ConnectScreen onConnect={connect} /> : null}
      {status === "waiting" ? (
        <StatusScreen detail={`on ${name}`} isActive isBusy={isBusy} leaveLabel="Cancel" onLeave={leave} title="Press Allow" />
      ) : null}
      {status === "connecting" ? (
        <StatusScreen detail={`to ${name}`} isActive isBusy={isBusy} leaveLabel="Cancel" onLeave={leave} title="Connecting" />
      ) : null}
      {status === "listening" ? (
        <ListeningScreen
          delayMs={receiver.delayMs}
          desktopName={desktop?.name ?? "Your computer"}
          isBusy={isBusy}
          isPlaying={receiver.isPlaying}
          levelsRef={receiver.levelsRef}
          onDisconnect={leave}
          onTogglePlayback={() => void receiver.togglePlayback()}
        />
      ) : null}
      {status === "denied" ? (
        <StatusScreen
          detail={`Allow this phone on ${name} first`}
          isActive={false}
          isBusy={isBusy}
          leaveLabel="Back"
          onLeave={leave}
          retry={{ label: "Ask again", onRetry: retry }}
          title="Not allowed"
        />
      ) : null}
      {status === "ended" ? (
        <StatusScreen
          detail={receiver.message}
          isActive={false}
          isBusy={isBusy}
          leaveLabel="Back"
          onLeave={leave}
          retry={{ label: "Try again", onRetry: retry }}
          title="Not connected"
        />
      ) : null}
      <Toaster position="top-center" visibleToasts={1} />
    </MobileLayout>
  );
}

export default App;

function ConnectScreen({ onConnect }: { onConnect: (desktop: Desktop) => Promise<void> }) {
  const hosts = useNearbyHosts();
  const update = useAppUpdate();
  const videoRef = useRef<HTMLVideoElement>(null);
  const { camera, isWrongCode, allow } = useQrScanner(videoRef, (payload) => {
    void onConnect({ payload, method: "qr", name: nameOf(hosts, payload) });
  });
  const isAlone = hosts.length === 0;
  const isCameraOn = camera === "on";

  return (
    <div className={cn("relative flex w-full flex-1 flex-col items-center justify-center", isCameraOn ? "gap-[3dvh] pb-14" : "gap-[7dvh]")}>
      <h1 className="sr-only">eko</h1>
      {update.isWaiting ? (
        <button
          className="absolute top-2 z-10 h-11 animate-in rounded-full bg-foreground/10 px-5 text-[15px] font-bold fade-in"
          onClick={update.install}
          type="button"
        >
          Update eko
        </button>
      ) : null}
      {isCameraOn
        ? <ScanCamera isWrongCode={isWrongCode} videoRef={videoRef} />
        : <ScanCircle isCompact={!isAlone} isRefused={camera === "refused"} onAllow={allow} />}
      {isAlone ? null : (
        <NearbyHosts
          hosts={hosts}
          isSlim={isCameraOn}
          onSelect={(host) => void onConnect({
            payload: { version: 1, local: { host: host.host, port: host.port }, hosted: null },
            method: "discovery",
            name: host.name,
          })}
        />
      )}
      <button
        className="absolute bottom-0 h-11 px-5 text-[13px] font-semibold text-muted-foreground/70"
        onClick={() => void openUrl(PRIVACY_URL).catch(logBrowserError)}
        type="button"
      >
        Privacy
      </button>
    </div>
  );
}

function logBrowserError(error: unknown) {
  console.warn("Could not open the privacy policy", error);
}

/** The code carries no name, but a computer on this Wi-Fi has already said it. */
function nameOf(hosts: DiscoveredHost[], payload: QrPairingPayload): string | null {
  return hosts.find((host) => hostKey(host) === hostKey(payload.local))?.name ?? null;
}
