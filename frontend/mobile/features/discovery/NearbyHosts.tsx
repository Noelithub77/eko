import { Laptop } from "lucide-react";
import { useState, type UIEvent } from "react";
import { cn } from "@shared/lib/utils";
import type { DiscoveredHost } from "@shared/types/signaling";
import { hostKey } from "./use-nearby-hosts";

type NearbyHostsProps = {
  hosts: DiscoveredHost[];
  onSelect: (host: DiscoveredHost) => void;
};

export function NearbyHosts({ hosts, onSelect }: NearbyHostsProps) {
  const [scrolledTo, setScrolledTo] = useState(0);
  const active = Math.min(scrolledTo, hosts.length - 1);

  const followScroll = (event: UIEvent<HTMLUListElement>) => {
    const { scrollLeft, scrollWidth, clientWidth } = event.currentTarget;
    const distance = scrollWidth - clientWidth;
    setScrolledTo(distance > 0 ? Math.round((scrollLeft / distance) * (hosts.length - 1)) : 0);
  };

  return (
    <section aria-label="Nearby computers" className="w-full animate-in fade-in slide-in-from-bottom-4 duration-500">
      <h2 className="text-[15px] font-semibold text-muted-foreground">Nearby</h2>
      <ul
        className="mt-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-[19%] [scrollbar-width:none]"
        onScroll={followScroll}
      >
        {hosts.map((host, index) => (
          <li className="w-full shrink-0 snap-center" key={hostKey(host)}>
            <button
              className={cn(
                "flex h-36 w-full flex-col items-center justify-center gap-3 rounded-[30px] px-4 transition-[background-color,scale] duration-300 active:scale-[.97]",
                index === active ? "bg-teal/15" : "scale-90 bg-foreground/5",
              )}
              onClick={(event) => {
                if (index === active) onSelect(host);
                else event.currentTarget.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
              }}
              type="button"
            >
              <Laptop aria-hidden="true" className="size-9 text-teal" strokeWidth={1.6} />
              <span className="w-full truncate text-lg font-bold">{host.name ?? "Computer"}</span>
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
