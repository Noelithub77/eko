import { useRef } from "react";
import { EkoMark } from "@shared/components/EkoMark";
import { cn } from "@shared/lib/utils";
import type { QrPairingPayload } from "@shared/types/stream";
import { useQrScanner } from "./use-qr-scanner";

type ScanCircleProps = {
  /** Makes room for the computers below. */
  isCompact: boolean;
  onScanned: (payload: QrPairingPayload) => void;
};

export function ScanCircle({ isCompact, onScanned }: ScanCircleProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const { camera, isWrongCode, allow } = useQrScanner(videoRef, onScanned);

  return (
    <section className="flex flex-col items-center gap-6">
      <div
        className={cn(
          "relative overflow-hidden rounded-full bg-foreground/5 transition-[width,height] duration-500",
          isCompact ? "size-[min(70vw,36dvh)]" : "size-[min(84vw,46dvh)]",
        )}
      >
        <video
          aria-label="Camera"
          className={cn("size-full object-cover", camera !== "on" && "invisible")}
          muted
          playsInline
          ref={videoRef}
        />
        {camera !== "on" ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-5">
            <EkoMark animated className="size-[38%]" />
            <button
              className="h-12 rounded-full bg-foreground px-6 font-bold text-background transition-transform active:scale-95"
              onClick={allow}
              type="button"
            >
              Allow camera
            </button>
          </div>
        ) : null}
      </div>
      <p aria-live="polite" className="px-8 text-[17px] font-semibold text-muted-foreground">
        {camera === "refused"
          ? "Allow the camera for eko in Android settings"
          : isWrongCode ? "That is not an eko code" : "Scan the code on your computer"}
      </p>
    </section>
  );
}
