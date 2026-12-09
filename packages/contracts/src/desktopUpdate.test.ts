import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { ServerDesktopUpdateStatus } from "./desktopUpdate";

const decode = Schema.decodeUnknownSync(ServerDesktopUpdateStatus);
const base = { supported: true, state: null, busy: false, message: null };

describe("ServerDesktopUpdateStatus", () => {
  it("decodes a status without activeThreadCount (older senders)", () => {
    expect(decode(base)).toEqual(base);
  });

  it("decodes activeThreadCount and rejects negative counts", () => {
    expect(decode({ ...base, busy: true, activeThreadCount: 2 }).activeThreadCount).toBe(2);
    expect(() => decode({ ...base, activeThreadCount: -1 })).toThrow();
  });
});
