import { describe, expect, it, vi } from "vitest";

import { runReadOnlyScript } from "./executeScript.ts";

const neverAborted = new AbortController().signal;

function run(
  code: string,
  call: Parameters<typeof runReadOnlyScript>[0]["call"] = async () => null,
  signal = neverAborted,
) {
  return runReadOnlyScript({ code, call, signal });
}

describe("read-only agent scripts", () => {
  it("chains search results through normal JavaScript filtering and mapping", async () => {
    const call = vi.fn(async (name: "search" | "read", args: unknown) => {
      expect(name).toBe("search");
      expect(args).toEqual({ query: "birds" });
      return {
        items: [
          { title: "bird song", score: 3 },
          { title: "house", score: 1 },
        ],
      };
    });

    await expect(
      run(
        `const result = await tools.search({ query: "birds" });
         return result.items.filter((item) => item.score > 1).map((item) => item.title);`,
        call,
      ),
    ).resolves.toEqual(["bird song"]);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("does not expose Node globals or module imports", async () => {
    await expect(
      run(`
        let importBlocked = false;
        try { await import("node:fs"); } catch { importBlocked = true; }
        return {
          process: typeof process,
          require: typeof require,
          fs: typeof fs,
          fetch: typeof fetch,
          bun: typeof Bun,
          importBlocked,
        };
      `),
    ).resolves.toEqual({
      process: "undefined",
      require: "undefined",
      fs: "undefined",
      fetch: "undefined",
      bun: "undefined",
      importBlocked: true,
    });
  });

  it("supports a top-level return inside the async wrapper", async () => {
    await expect(run(`return "kept";`)).resolves.toBe("kept");
  });

  it("interrupts synchronous and microtask-only loops", async () => {
    await expect(run(`while (true) {}`)).rejects.toThrow(/100 ms CPU limit/);
    await expect(
      run(`
        const loop = () => Promise.resolve().then(loop);
        loop();
        return "done";
      `),
    ).rejects.toThrow(/100 ms CPU limit/);
  });

  it("bounds guest getters and JSON hooks inside CPU slices", async () => {
    await expect(run(`return { toJSON() { while (true) {} } };`)).rejects.toThrow(
      /100 ms CPU limit/,
    );
    await expect(
      run(
        `const args = new Proxy({}, { ownKeys() { while (true) {} } }); await tools.search(args);`,
      ),
    ).rejects.toThrow(/100 ms CPU limit/);
    await expect(
      run(
        `Object.defineProperty(Object.prototype, "then", { get() { while (true) {} } });
         return await tools.search({});`,
        async () => ({ ok: true }),
      ),
    ).rejects.toThrow(/100 ms CPU limit/);
  });

  it("contains a guest memory allocation bomb", async () => {
    await expect(run(`return new Array(20_000_000).fill("x").length;`)).rejects.toThrow(
      /memory|allocation/i,
    );
  });

  it("limits returned JSON, bridge bytes, code size, and call count", async () => {
    await expect(run(`return "x".repeat(1_048_577);`)).rejects.toThrow(/Script result exceeds/);

    await expect(
      run(`for (let i = 0; i < 6; i++) await tools.search({ i }); return true;`, async () =>
        "x".repeat(800_000),
      ),
    ).rejects.toThrow(/Tool bridge data exceeds/);

    await expect(run(" ".repeat(16 * 1024 + 1))).rejects.toThrow(/code exceeds/);
    await expect(
      run(
        `await Promise.all(Array.from({ length: 33 }, (_, i) => tools.search({ i }))); return true;`,
      ),
    ).rejects.toThrow(/32-call tool limit/);
    const call = vi.fn(async () => null);
    await expect(
      run(`return await tools.read({ path: "x".repeat(9_000) });`, call),
    ).rejects.toThrow(/arguments exceed the 8192-byte limit/);
    expect(call).not.toHaveBeenCalled();
  });

  it("runs at most four host operations concurrently", async () => {
    let active = 0;
    let maximumActive = 0;
    const call = vi.fn(async () => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return { ok: true };
    });

    await expect(
      run(
        `await Promise.all(Array.from({ length: 8 }, (_, i) => tools.search({ i }))); return true;`,
        call,
      ),
    ).resolves.toBe(true);
    expect(maximumActive).toBe(4);
    expect(active).toBe(0);
  });

  it("aborts in-flight work and never starts queued calls after cancellation", async () => {
    const controller = new AbortController();
    const call = vi.fn(
      (_name: "search" | "read", _args: unknown, signal: AbortSignal) =>
        new Promise<unknown>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const result = run(
      `await Promise.all(Array.from({ length: 8 }, (_, i) => tools.search({ i }))); return true;`,
      call,
      controller.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort(new Error("cancelled by caller"));

    await expect(result).rejects.toThrow(/cancelled by caller/);
    expect(call).toHaveBeenCalledTimes(4);
    expect(call.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true);
  });

  it("returns readable host failures when the guest catches them", async () => {
    const result = await run(
      `try { await tools.read({ path: "missing" }); } catch (error) { return error.message; }
       return "unexpected";`,
      async () => {
        throw new Error("file not found");
      },
    );
    expect(result).toBe("file not found");
  });

  it("caps unhandled rejection messages and count", async () => {
    await expect(run(`Promise.reject("x".repeat(2_000_000)); return true;`)).rejects.toThrow(
      /oversized error message/,
    );
    await expect(
      run(`for (let i = 0; i < 65; i++) Promise.reject("rejected"); return true;`),
    ).rejects.toThrow(/64-unhandled-rejection limit/);
  });
});
