// FILE: repositoryPath.ts
// Purpose: Candidate workspace-root spellings for matching a repository path an agent typed.
// Layer: Project agent helper

import path from "node:path";

import { isUncPath, isWindowsDrivePath } from "@synara/shared/path";

/**
 * Stored workspace roots match by exact string, but an agent may type the same
 * folder with other separators, a trailing slash or another drive-letter case
 * ("D:/Projects/traplol/" for "D:\Projects\traplol"). Windows paths are never
 * passed through `path.resolve`, which would join them to the server's cwd on
 * macOS or Linux. Returns spellings to try in order; the first is the most literal.
 */
export function repositoryPathCandidates(input: string): ReadonlyArray<string> {
  const raw = input.trim();
  if (raw.length === 0) return [];
  const candidates = new Set<string>([raw]);
  if (isWindowsDrivePath(raw) || isUncPath(raw)) {
    const stripped = raw.replace(/[\\/]+$/, "");
    const body = isWindowsDrivePath(raw) && stripped.length === 2 ? `${stripped}\\` : stripped;
    const variants = [body.replace(/\//g, "\\"), body.replace(/\\/g, "/")];
    for (const variant of variants) {
      candidates.add(variant);
      if (isWindowsDrivePath(variant)) {
        candidates.add(variant.charAt(0).toUpperCase() + variant.slice(1));
        candidates.add(variant.charAt(0).toLowerCase() + variant.slice(1));
      }
    }
  } else {
    candidates.add(path.resolve(raw));
  }
  return [...candidates];
}
