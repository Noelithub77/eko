import { Laptop } from "lucide-react";
import { useState, type UIEvent } from "react";
import { cn } from "@shared/lib/utils";
import type { DiscoveredHost } from "@shared/types/signaling";
import { hostKey } from "./use-nearby-hosts";

type NearbyHostsProps = {
  hosts: DiscoveredHost[];
  /** One low row, so the camera above stays clear. */
  isSlim: boolean;
  onSelect: (host: DiscoveredHost) => void;
};

export function NearbyHosts({ hosts, isSlim, onSelect }: NearbyHostsProps) {
  const [scrolledTo, setScrolledTo] = useState(0);
  const active = Math.min(scrolledTo, hosts.length - 1);

  const followScroll = (event: UIEvent<HTMLUListElement>) => {
    const { scrollLeft, scrollWidth, clientWidth } = event.currentTarget;
    const distance = scrollWidth - clientWidth;
    setScrolledTo(distance > 0 ? Math.round((scrollLeft / distance) * (hosts.length - 1)) : 0);
  };

  return (
    <section aria-label="Nearby computers" className="relative w-full animate-in fade-in slide-in-from-bottom-4 duration-500">
      <h2 className={cn("text-[15px] font-semibold text-muted-foreground", isSlim && "sr-only")}>Nearby</h2>
      <ul
        className={cn("flex snap-x snap-mandatory gap-3 overflow-x-auto [scrollbar-width:none]", isSlim ? "px-[10%]" : "mt-4 px-[19%]")}
        onScroll={followScroll}
      >
        {hosts.map((host, index) => (
          <li className="w-full shrink-0 snap-center" key={hostKey(host)}>
            <button
              className={cn(
                "flex w-full items-center justify-center gap-3 px-4 transition-[background-color,scale] duration-300 active:scale-[.97]",
                isSlim ? "h-[72px] rounded-3xl" : "h-36 flex-col rounded-[30px]",
                index === active ? "bg-teal/15" : "scale-90 bg-foreground/5",
              )}
              onClick={(event) => {
                if (index === active) onSelect(host);
                else event.currentTarget.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
              }}
              type="button"
            >
              <Laptop aria-hidden="true" className={cn("shrink-0 text-teal", isSlim ? "size-7" : "size-9")} strokeWidth={1.6} />
              <span className={cn("truncate text-lg font-bold", !isSlim && "w-full")}>{host.name ?? "Computer"}</span>
            </button>
          </li>
        ))}
      </ul>
      {hosts.length > 1 ? (
        <div aria-hidden="true" className="mt-4 flex justify-center gap-1.5">
          {hosts.map((host, index) => (
            <span
              className={cn("h-1.5 rounded-full transition-all", index === active ? "w-4 bg-teal" : "w-1.5 bg-foreground/20")}
              key={hostKey(host)}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}
