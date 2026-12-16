import { useEffect, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";

import { CentralIcon } from "~/lib/central-icons";
import {
  DEFAULT_PROJECT_ICON,
  projectColorValue,
  type ProjectAppearance,
  type ProjectColor,
} from "~/lib/projectAppearance";
import { cn } from "~/lib/utils";
import type { Project } from "~/types";
import { resolveExecutionResource } from "~/lib/wsHttpUrl";
import { FolderIcon, FolderOpenIcon } from "~/lib/icons";
import { DisclosureChevron } from "./ui/DisclosureChevron";

const faviconLoads = new Map<string, boolean>();
const faviconProbes = new Set<string>();
const faviconListeners = new Set<() => void>();

function subscribeToFaviconLoads(listener: () => void) {
  faviconListeners.add(listener);
  return () => {
    faviconListeners.delete(listener);
  };
}

function recordFaviconLoad(src: string, loads: boolean) {
  if (faviconLoads.get(src) === loads) return;
  faviconLoads.set(src, loads);
  for (const listener of faviconListeners) listener();
}

function useProjectFavicon(cwd: string): string | null {
  const src = resolveExecutionResource({ kind: "project-favicon", cwd });
  const loads = useSyncExternalStore(subscribeToFaviconLoads, () => faviconLoads.get(src) === true);

  // Probe with Image() so Electron/file-origin behaves like the visible <img>; re-probing per mount is cheap (server caches the answer an hour).
  useEffect(() => {
    if (faviconProbes.has(src)) return;
    faviconProbes.add(src);
    const image = new Image();
    const settle = (loaded: boolean) => {
      faviconProbes.delete(src);
      recordFaviconLoad(src, loaded);
    };
    image.addEventListener("load", () => settle(true));
    image.addEventListener("error", () => settle(false));
    image.src = src;
  }, [src]);

  return loads ? src : null;
}

function colorStyle(color: ProjectColor | null): CSSProperties | undefined {
  return color ? { color: projectColorValue(color) } : undefined;
}

const LOGO_FRAME_CLASS_NAME = "rounded-[3px] ring-1 ring-foreground/15";

export function ProjectEmojiGlyph({ emoji, className }: { emoji: string; className?: string }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden className={cn("shrink-0 overflow-visible", className)}>
      <text x="10" y="10.5" dominantBaseline="central" textAnchor="middle" fontSize="19">
        {emoji}
      </text>
    </svg>
  );
}

type ProjectGlyphProps = {
  cwd: string;
  expanded: boolean;
  appearance?: ProjectAppearance | null | undefined;
};

export function ProjectSidebarIcon({
  cwd,
  expanded,
  appearance,
  glyphClassName = "size-4",
  logo = true,
}: ProjectGlyphProps & {
  glyphClassName?: string;
  /** False when `cwd` is another computer's path: this server cannot read its favicon. */
  logo?: boolean;
}) {
  if (appearance?.kind === "emoji") {
    return <ProjectEmojiGlyph emoji={appearance.emoji} className={glyphClassName} />;
  }
  if (appearance?.kind === "icon" && appearance.icon !== DEFAULT_PROJECT_ICON) {
    return (
      <CentralIcon
        name={appearance.icon}
        className={glyphClassName}
        style={colorStyle(appearance.color)}
      />
    );
  }
  const FolderGlyph = expanded ? FolderOpenIcon : FolderIcon;
  const folder = (
    <FolderGlyph className={glyphClassName} style={colorStyle(appearance?.color ?? null)} />
  );
  return appearance?.color || !logo ? (
    folder
  ) : (
    <ProjectLogo cwd={cwd} className={glyphClassName} fallback={folder} />
  );
}

type RowProject = Pick<Project, "kind" | "cwd" | "remoteName" | "appearance">;

/**
 * The glyph of a thread row's project. A row of another computer carries that computer's
 * project: its emoji or icon still shows, but its favicon lives on a path this server cannot
 * read, so the logo comes from this computer's project of the same repository, if any.
 */
export function resolveThreadRowProjectGlyph(input: {
  project: RowProject | undefined;
  /** The row belongs to another computer. */
  foreign: boolean;
  localProjects: readonly RowProject[];
}): { cwd: string; appearance: ProjectAppearance | null; logo: boolean } | null {
  const { project } = input;
  if (!project) return null;
  const appearance = project.appearance ?? null;
  if (!input.foreign) return { cwd: project.cwd, appearance, logo: true };
  const key = project.remoteName.trim().toLowerCase();
  const twin =
    key && project.kind !== "chat"
      ? input.localProjects.find(
          (local) => local.kind === project.kind && local.remoteName.trim().toLowerCase() === key,
        )
      : undefined;
  return twin
    ? { cwd: twin.cwd, appearance: appearance ?? twin.appearance ?? null, logo: true }
    : { cwd: project.cwd, appearance, logo: false };
}

function ProjectLogo({
  cwd,
  className,
  fallback,
}: {
  cwd: string;
  className: string;
  fallback: ReactNode;
}) {
  const favicon = useProjectFavicon(cwd);
  if (!favicon) return fallback;
  return (
    <img
      src={favicon}
      alt=""
      aria-hidden="true"
      className={cn(className, "object-contain", LOGO_FRAME_CLASS_NAME)}
      onError={() => recordFaviconLoad(favicon, false)}
    />
  );
}

export function ProjectDisclosureChevron({
  cwd,
  expanded,
  appearance,
  className,
}: ProjectGlyphProps & { className?: string }) {
  if (
    appearance?.kind === "emoji" ||
    (appearance?.kind === "icon" && appearance.icon !== DEFAULT_PROJECT_ICON)
  ) {
    return <DisclosureChevron open={expanded} className={className} />;
  }
  if (appearance?.color) return null;
  return <LogoDisclosureChevron cwd={cwd} expanded={expanded} className={className} />;
}

function LogoDisclosureChevron({
  cwd,
  expanded,
  className,
}: {
  cwd: string;
  expanded: boolean;
  className: string | undefined;
}) {
  return useProjectFavicon(cwd) ? (
    <DisclosureChevron open={expanded} className={className} />
  ) : null;
}
