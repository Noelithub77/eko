import { useEffect, useState } from "react";
import type { DiscoveredHost } from "@shared/types/signaling";
import { findNearbyHosts } from "@shared/utils/api";
import { logError } from "@shared/utils/logger";
import { useIsVisible } from "../../hooks/use-is-visible";

const SEARCH_PAUSE_MS = 2000;
/** One missed search is often only a lost packet, so a computer stays for the next one. */
const MISSES_ALLOWED = 1;

type Seen = { host: DiscoveredHost; misses: number };

export function hostKey(host: Pick<DiscoveredHost, "host" | "port">): string {
  return `${host.host}:${host.port}`;
}

/** Keeps looking for computers on this Wi-Fi while the screen is on. */
export function useNearbyHosts(): DiscoveredHost[] {
  const isVisible = useIsVisible();
  const [seen, setSeen] = useState<Seen[]>([]);

  useEffect(() => {
    if (!isVisible) return;
    let isActive = true;
    let timer = 0;
    const search = async () => {
      try {
        const found = await findNearbyHosts();
        if (isActive) setSeen((current) => mergeHosts(current, found));
      } catch (error) {
        void logError("Find nearby hosts failed", error);
      }
      if (isActive) timer = window.setTimeout(() => void search(), SEARCH_PAUSE_MS);
    };
    void search();
    return () => {
      isActive = false;
      window.clearTimeout(timer);
    };
  }, [isVisible]);

  return seen.map((entry) => entry.host);
}

/** Known computers keep their place, so a card never moves under a finger. */
function mergeHosts(current: Seen[], found: DiscoveredHost[]): Seen[] {
  const fresh = new Map(found.map((host) => [hostKey(host), host]));
  const kept = current.flatMap((entry) => {
    const host = fresh.get(hostKey(entry.host));
    fresh.delete(hostKey(entry.host));
    if (host) return [{ host, misses: 0 }];
    return entry.misses < MISSES_ALLOWED ? [{ ...entry, misses: entry.misses + 1 }] : [];
  });
  return [...kept, ...[...fresh.values()].map((host) => ({ host, misses: 0 }))];
}
