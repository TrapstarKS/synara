import { describe, expect, it } from "vitest";

import {
  describeUpdateInstallRefusal,
  resolveQuitAndInstallArgs,
  type UpdateInstallAdmissionInput,
} from "./updateInstallAdmission";

const ready: UpdateInstallAdmissionInput = {
  isQuitting: false,
  runtimeRecoveryActive: false,
  interfaceUpdateBusy: false,
  updaterConfigured: true,
  checkInFlight: false,
  downloadInFlight: false,
  status: "downloaded",
};

describe("describeUpdateInstallRefusal", () => {
  it("admits a downloaded update when nothing else is running", () => {
    expect(describeUpdateInstallRefusal(ready)).toBeNull();
  });

  it.each([
    ["isQuitting", { isQuitting: true }],
    ["runtimeRecoveryActive", { runtimeRecoveryActive: true }],
    ["interfaceUpdateBusy", { interfaceUpdateBusy: true }],
    ["updaterConfigured", { updaterConfigured: false }],
    ["checkInFlight", { checkInFlight: true }],
    ["downloadInFlight", { downloadInFlight: true }],
    ["status", { status: "available" }],
  ] as const)("always explains a refusal caused by %s", (_name, patch) => {
    const reason = describeUpdateInstallRefusal({ ...ready, ...patch });
    expect(reason).toEqual(expect.any(String));
    expect(reason?.length).toBeGreaterThan(0);
  });
});

describe("resolveQuitAndInstallArgs", () => {
  it("installs silently and relaunches on Windows", () => {
    expect(resolveQuitAndInstallArgs("win32")).toEqual({ isSilent: true, isForceRunAfter: true });
  });

  it("keeps the default arguments elsewhere", () => {
    expect(resolveQuitAndInstallArgs("darwin")).toEqual({
      isSilent: false,
      isForceRunAfter: false,
    });
    expect(resolveQuitAndInstallArgs("linux")).toEqual({
      isSilent: false,
      isForceRunAfter: false,
    });
  });
});
