// FILE: PausedNoticeBanner.tsx
// Purpose: Slim paused notice shown above the composer, shared by the hub pause
//          (GroupPausedBanner) and the peer-computer pause (#431).
// Layer: Web component
// Exports: PausedNoticeBanner

import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { PauseIcon } from "~/lib/icons";

export function PausedNoticeBanner(props: {
  readonly message: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <div
      role="status"
      className={cn(
        "flex items-center gap-2 rounded-md border border-[color:var(--color-border-light)]",
        "bg-[var(--sidebar-accent)]/40 px-3 py-2 text-ui text-muted-foreground",
      )}
    >
      <PauseIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">{props.message}</span>
      {props.action}
    </div>
  );
}
