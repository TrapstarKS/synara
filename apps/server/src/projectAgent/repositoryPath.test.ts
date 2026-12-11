import { describe, expect, it } from "vitest";

import { repositoryPathCandidates } from "./repositoryPath.ts";

describe("repositoryPathCandidates", () => {
  it("offers every Windows spelling without joining it to the server cwd", () => {
    const candidates = repositoryPathCandidates("D:/Projects/traplol/");
    expect(candidates).toEqual(
      expect.arrayContaining([
        "D:/Projects/traplol/",
        "D:\\Projects\\traplol",
        "D:/Projects/traplol",
        "d:\\Projects\\traplol",
      ]),
    );
    expect(candidates.some((candidate) => candidate.includes(process.cwd()))).toBe(false);
  });

  it("keeps the literal spelling first and handles drive roots and UNC paths", () => {
    expect(repositoryPathCandidates(" D:\\Projects\\traplol ")[0]).toBe("D:\\Projects\\traplol");
    expect(repositoryPathCandidates("C:\\")).toContain("C:\\");
    expect(repositoryPathCandidates("\\\\server\\share\\repo\\")).toContain(
      "\\\\server\\share\\repo",
    );
  });

  it("resolves POSIX paths and ignores blanks", () => {
    expect(repositoryPathCandidates("/tmp/app/")).toContain("/tmp/app");
    expect(repositoryPathCandidates("   ")).toEqual([]);
  });
});
