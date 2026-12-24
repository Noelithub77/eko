import { EkoMark } from "@shared/components/EkoMark";
import { cn } from "@shared/lib/utils";

type StatusScreenProps = {
  title: string;
  detail: string;
  /** The mark fades once nothing is going on. */
  isActive: boolean;
  leaveLabel: string;
  isBusy: boolean;
  onLeave: () => void;
  retry?: { label: string; onRetry: () => void };
};

export function StatusScreen({ title, detail, isActive, leaveLabel, isBusy, onLeave, retry }: StatusScreenProps) {
  return (
    <>
      <div className="flex flex-1 flex-col items-center justify-center gap-10 px-8">
        <div className="grid size-[min(70vw,36dvh)] place-items-center rounded-full bg-foreground/5">
          <EkoMark
            animated
            className={cn("size-[58%] transition-[opacity,filter] duration-500", isActive ? "status-breathe" : "opacity-30 grayscale")}
          />
        </div>
        <div aria-live="polite">
          <h1 className="text-3xl font-bold tracking-tight">{title}</h1>
          <p className="mt-2 text-[17px] font-semibold text-balance text-muted-foreground">{detail}</p>
        </div>
      </div>
      <div className="flex w-full flex-col items-center gap-2 px-8">
        {retry ? (
          <button
            className="h-14 w-full rounded-full bg-foreground/10 text-lg font-bold transition-transform active:scale-[.98]"
            onClick={retry.onRetry}
            type="button"
          >
            {retry.label}
          </button>
        ) : null}
        <button
          className="h-12 rounded-full px-6 font-semibold text-muted-foreground disabled:opacity-50"
          disabled={isBusy}
          onClick={onLeave}
          type="button"
        >
          {leaveLabel}
        </button>
      </div>
    </>
  );
}
