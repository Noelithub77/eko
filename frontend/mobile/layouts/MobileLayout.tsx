import type { ReactNode } from "react";

export function MobileLayout({ children }: { children: ReactNode }) {
  return (
    <main className="mobile-shell mx-auto flex h-dvh max-w-[480px] flex-col items-center overflow-hidden text-center text-foreground">
      {children}
    </main>
  );
}
