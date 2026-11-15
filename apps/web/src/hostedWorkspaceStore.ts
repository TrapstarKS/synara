import { create } from "zustand";

interface HostedWorkspaceState {
  open: boolean;
  targetUrl: string | null;
  currentUrl: string | null;
  navigationVersion: number;
  remember: (url: string) => void;
  show: (url?: string) => void;
  close: () => void;
}

export const useHostedWorkspaceStore = create<HostedWorkspaceState>((set) => ({
  open: false,
  targetUrl: null,
  currentUrl: null,
  navigationVersion: 0,
  remember: (url) => set({ currentUrl: url }),
  show: (url) =>
    set((state) => ({
      open: true,
      targetUrl: url ?? null,
      navigationVersion: state.navigationVersion + 1,
    })),
  close: () => set({ open: false, targetUrl: null }),
}));
