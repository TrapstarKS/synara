import type { RemoteComputerDirectory, RemoteComputerSummary } from "@synara/contracts";

export function isMatesAppPage(): boolean {
  return (
    typeof document !== "undefined" &&
    document.querySelector('link[rel="manifest"][href="/mates/manifest.webmanifest"]') !== null
  );
}

export function isRemoteComputerPage(): boolean {
  return (
    typeof document !== "undefined" &&
    document.querySelector('meta[name="synara-mobile-remote"][content="true"]') !== null
  );
}

export function readRemoteComputerDirectory(value: unknown): RemoteComputerDirectory {
  if (!value || typeof value !== "object") throw new Error("Invalid computer directory.");
  const status = value as Record<string, unknown>;
  if ((status.host !== null && typeof status.host !== "string") || !Array.isArray(status.hosts))
    throw new Error("Invalid computer directory.");
  const ids = new Set<string>();
  const hosts = status.hosts.map((value): RemoteComputerSummary => {
    if (!value || typeof value !== "object") throw new Error("Invalid computer directory.");
    const host = value as Record<string, unknown>;
    if (
      typeof host.id !== "string" ||
      !host.id ||
      ids.has(host.id) ||
      typeof host.name !== "string" ||
      typeof host.online !== "boolean" ||
      (host.os !== undefined && typeof host.os !== "string")
    )
      throw new Error("Invalid computer directory.");
    ids.add(host.id);
    return {
      id: host.id,
      name: host.name,
      online: host.online,
      ...(typeof host.os === "string" ? { os: host.os } : {}),
    };
  });
  return { host: status.host, hosts };
}

export async function fetchRemoteComputers(signal?: AbortSignal): Promise<RemoteComputerDirectory> {
  const response = await fetch("/mobile/api/status", {
    credentials: "same-origin",
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error("Could not load computers.");
  return readRemoteComputerDirectory(await response.json());
}

export function remoteComputerUrl(computerId: string): string {
  if (isMatesAppPage()) return `/mates/host/${encodeURIComponent(computerId)}?to=/mates`;
  return `/mobile/host/${encodeURIComponent(computerId)}?to=/`;
}

/** Leaves the proxied page for another computer's page on the same hub. */
export function openRemoteComputer(computerId: string): void {
  window.location.assign(remoteComputerUrl(computerId));
}
