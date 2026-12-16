import type { Mate, ThreadId } from "@synara/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";

import { openRemoteMate, type SidebarMateEntry } from "~/mates/remoteMates.logic";
import { matesPageSearch } from "~/mates/matesNotifications.logic";

import { useOptionalSidebar } from "../ui/sidebar";

export function useOpenMate() {
  const navigate = useNavigate();
  const setOpenMobile = useOptionalSidebar()?.setOpenMobile;
  return useCallback(
    (mate?: Pick<Mate, "id" | "kind">) => {
      setOpenMobile?.(false);
      void navigate({ to: "/mates", search: mate ? matesPageSearch(mate) : {} });
    },
    [navigate, setOpenMobile],
  );
}

export function useOpenSidebarMate() {
  const openHere = useOpenMate();
  const setOpenMobile = useOptionalSidebar()?.setOpenMobile;
  return useCallback(
    (entry: SidebarMateEntry) => {
      if (entry.where === "here") return openHere(entry.mate);
      setOpenMobile?.(false);
      openRemoteMate(entry);
    },
    [openHere, setOpenMobile],
  );
}

export function useOpenTask() {
  const navigate = useNavigate();
  return useCallback(
    (threadId: ThreadId | null) =>
      void navigate({
        to: "/mates",
        search: (previous: { readonly mate?: string; readonly task?: string }) => ({
          ...(previous.mate ? { mate: previous.mate } : {}),
          ...(threadId ? { task: threadId } : {}),
        }),
      }),
    [navigate],
  );
}
