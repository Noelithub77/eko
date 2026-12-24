import { useState, type RefObject } from "react";
import { cn } from "@shared/lib/utils";

type ScanCameraProps = {
  videoRef: RefObject<HTMLVideoElement | null>;
  isWrongCode: boolean;
};

/** The camera fills the phone. Everything else on the screen lies on top of it. */
export function ScanCamera({ videoRef, isWrongCode }: ScanCameraProps) {
  const [hasPicture, setHasPicture] = useState(false);

  return (
    <>
      <div className={cn("fixed inset-0 transition-opacity duration-500", !hasPicture && "opacity-0")}>
        <video
          aria-label="Camera"
          className="size-full object-cover"
          muted
          onPlaying={() => setHasPicture(true)}
          playsInline
          ref={videoRef}
        />
        <div className="absolute inset-0 bg-linear-to-b from-background/55 via-transparent via-25% to-transparent" />
        <div className="absolute inset-x-0 bottom-0 h-1/2 bg-linear-to-t from-background from-15% via-background/80 via-50% to-transparent" />
      </div>
      <section className="relative flex w-full flex-1 flex-col items-center justify-center gap-[5dvh]">
        <svg aria-hidden="true" className="size-[min(80vw,44dvh)]" fill="none" strokeLinecap="round" strokeWidth="2.2" viewBox="0 0 100 100">
          <path className="stroke-coral" d="M2 26V20A18 18 0 0 1 20 2H26" />
          <path className="stroke-teal" d="M98 74V80A18 18 0 0 1 80 98H74" />
        </svg>
        <h2 aria-live="polite" className="text-[28px] leading-tight font-extrabold tracking-tight">
          {isWrongCode ? "That is not an eko code" : "Scan the code"}
        </h2>
      </section>
    </>
  );
}
