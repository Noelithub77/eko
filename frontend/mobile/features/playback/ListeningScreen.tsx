import { Pause, Play } from "lucide-react";
import type { RefObject } from "react";
import { EchoWave } from "./EchoWave";

type ListeningScreenProps = {
  desktopName: string;
  delayMs: number | null;
  isPlaying: boolean;
  isBusy: boolean;
  levelsRef: RefObject<readonly number[]>;
  onTogglePlayback: () => void;
  onDisconnect: () => void;
};

export function ListeningScreen({ desktopName, delayMs, isPlaying, isBusy, levelsRef, onTogglePlayback, onDisconnect }: ListeningScreenProps) {
  const Icon = isPlaying ? Pause : Play;

  return (
    <>
      <EchoWave className="mt-[6dvh] h-[40dvh] w-full" isPlaying={isPlaying} levelsRef={levelsRef} />
      <h1 className="w-full truncate px-8 text-3xl font-bold tracking-tight">{desktopName}</h1>
      <p className="mt-2 text-[17px] font-semibold text-muted-foreground tabular-nums">
        {!isPlaying ? "Paused" : delayMs === null ? "Live" : <><span className="font-bold text-teal">{Math.round(delayMs)} ms</span> delay</>}
      </p>
      <button
        aria-label={isPlaying ? "Pause" : "Play"}
        className="my-auto grid size-20 shrink-0 place-items-center rounded-full bg-foreground/10 transition-transform active:scale-95 disabled:opacity-50"
        disabled={isBusy}
        onClick={onTogglePlayback}
        type="button"
      >
        <Icon className="size-8 fill-current stroke-none" />
      </button>
      <button
        className="h-12 rounded-full px-6 font-semibold text-muted-foreground disabled:opacity-50"
        disabled={isBusy}
        onClick={onDisconnect}
        type="button"
      >
        Disconnect
      </button>
    </>
  );
}
