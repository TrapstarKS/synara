import { describe, expect, it } from "vitest";

import { isAlreadyAppliedLiveCommandOutput } from "./ProviderRuntimeIngestion.ts";

describe("isAlreadyAppliedLiveCommandOutput", () => {
  const liveEventId = "evt-1:live-command-output";
  const liveCommandId =
    "provider:evt-1:live-command-output:thread-activity-append:thread-1:tool.updated:evt-1:live-command-output";

  it("treats a replayed live command-output append collision as already applied", () => {
    expect(isAlreadyAppliedLiveCommandOutput(liveEventId, liveCommandId)).toBe(true);
  });

  it("still fails a collision on any other activity append", () => {
    expect(
      isAlreadyAppliedLiveCommandOutput(
        "evt-2",
        "provider:evt-2:thread-activity-append:thread-1:tool.completed:evt-2",
      ),
    ).toBe(false);
    expect(
      isAlreadyAppliedLiveCommandOutput(
        "evt-2",
        "provider:evt-2:live-command-output:thread-activity-append:x",
      ),
    ).toBe(false);
  });
});
