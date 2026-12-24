import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { checkAndroidUpdate, installAndroidUpdate } from "@shared/utils/api";
import { logError } from "@shared/utils/logger";
import { useIsVisible } from "../../hooks/use-is-visible";

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
/** Wi-Fi may join a moment after eko opens. */
const RETRY_MS = 60_000;

/** Downloads updates quietly. `isWaiting` is only true when Android wants the user to confirm one. */
export function useAppUpdate() {
  const isVisible = useIsVisible();
  const [isWaiting, setIsWaiting] = useState(false);
  const [failures, setFailures] = useState(0);
  const [retries, setRetries] = useState(0);
  const checkedAtRef = useRef(Number.NEGATIVE_INFINITY);

  useEffect(() => {
    // A waiting update is checked at once, because the user may be back from Android's settings.
    if (!isVisible || (!isWaiting && performance.now() - checkedAtRef.current < CHECK_EVERY_MS)) return;
    checkedAtRef.current = performance.now();
    checkAndroidUpdate()
      .then((version) => setIsWaiting(version !== null))
      .catch((error: unknown) => {
        checkedAtRef.current = Number.NEGATIVE_INFINITY;
        setFailures((count) => count + 1);
        void logError("Update check failed", error);
      });
  }, [isVisible, isWaiting, retries]);

  useEffect(() => {
    if (failures === 0 || !isVisible) return;
    const timer = window.setTimeout(() => setRetries(failures), RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [failures, isVisible]);

  const install = useCallback(() => {
    installAndroidUpdate().catch((error: unknown) => {
      void logError("Update failed", error);
      toast.error("Could not update. Try again later.");
    });
  }, []);

  return { isWaiting, install };
}
