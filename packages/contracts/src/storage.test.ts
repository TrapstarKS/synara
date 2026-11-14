import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { ServerStorageCleanupInput, ServerStorageUsageInput } from "./storage";

describe("storage cleanup requests", () => {
  it("accepts only supported inactivity windows", () => {
    for (const inactiveDays of [30, 60, 90]) {
      expect(Schema.is(ServerStorageUsageInput)({ inactiveDays })).toBe(true);
    }
    expect(Schema.is(ServerStorageUsageInput)({ inactiveDays: 0 })).toBe(false);
  });

  it("requires a bounded nonempty selection and a server-issued scan token", () => {
    expect(Schema.is(ServerStorageCleanupInput)({ scanId: "scan", itemIds: ["item"] })).toBe(true);
    expect(Schema.is(ServerStorageCleanupInput)({ scanId: "", itemIds: ["item"] })).toBe(false);
    expect(Schema.is(ServerStorageCleanupInput)({ scanId: "scan", itemIds: [] })).toBe(false);
    expect(
      Schema.is(ServerStorageCleanupInput)({ scanId: "scan", itemIds: Array(501).fill("item") }),
    ).toBe(false);
  });
});
