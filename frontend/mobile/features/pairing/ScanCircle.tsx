import { EkoMark } from "@shared/components/EkoMark";
import { cn } from "@shared/lib/utils";

type ScanCircleProps = {
  /** Makes room for the computers below. */
  isCompact: boolean;
  isRefused: boolean;
  onAllow: () => void;
};

export function ScanCircle({ isCompact, isRefused, onAllow }: ScanCircleProps) {
  return (
    <section className="flex flex-col items-center gap-6">
      <div
        className={cn(
          "flex flex-col items-center justify-center gap-5 rounded-full bg-foreground/5 transition-[width,height] duration-500",
          isCompact ? "size-[min(70vw,36dvh)]" : "size-[min(84vw,46dvh)]",
        )}
      >
        <EkoMark animated className="size-[38%]" />
        <button
          className="h-12 rounded-full bg-foreground px-6 font-bold text-background transition-transform active:scale-95"
          onClick={onAllow}
          type="button"
        >
          Allow camera
        </button>
      </div>
      <p aria-live="polite" className="px-8 text-[17px] font-semibold text-muted-foreground">
        {isRefused ? "Allow the camera for eko in Android settings" : "Scan the code on your computer"}
      </p>
    </section>
  );
}
