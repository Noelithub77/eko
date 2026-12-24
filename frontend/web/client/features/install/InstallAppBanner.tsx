import { Download, X } from "lucide-react";
import { useState } from "react";
import { EkoMark } from "@shared/components/EkoMark";
import { Button } from "@shared/components/ui/button";
import { detectDevice, downloadUrl } from "../../../landing/platform";

const DISMISSED_KEY = "eko-app-banner-dismissed";

/** Android can keep an app playing more reliably than a browser tab. */
export function InstallAppBanner() {
  const [isShown, setIsShown] = useState(
    () => detectDevice(navigator.platform, navigator.userAgent) === "android" && !localStorage.getItem(DISMISSED_KEY),
  );
  if (!isShown) return null;

  const dismiss = () => {
    localStorage.setItem(DISMISSED_KEY, "yes");
    setIsShown(false);
  };

  return (
    <aside className="flex shrink-0 items-center gap-3 rounded-2xl border bg-card py-2.5 pr-1.5 pl-3">
      <EkoMark className="size-8" />
      <p className="min-w-0 flex-1 text-sm font-semibold">Better in the app</p>
      <Button asChild className="h-9 rounded-full px-4" size="sm" variant="secondary">
        <a href={downloadUrl("android")}><Download />Install</a>
      </Button>
      <Button aria-label="Dismiss" className="size-9 text-muted-foreground" onClick={dismiss} size="icon" variant="ghost">
        <X />
      </Button>
    </aside>
  );
}
