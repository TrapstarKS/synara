import { create } from "zustand";

interface HostedWorkspaceState {
  open: boolean;
  targetUrl: string | null;
  show: (url?: string) => void;
  close: () => void;
}

export const useHostedWorkspaceStore = create<HostedWorkspaceState>((set) => ({
  open: false,
  targetUrl: null,
  show: (url) => set({ open: true, targetUrl: url ?? null }),
  close: () => set({ open: false, targetUrl: null }),
}));
