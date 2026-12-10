import { describe, expect, it } from "vitest";
import { botWorkMachineId, synaraConnectedMachineIds } from "./devicesBots";

describe("devicesBots", () => {
  it("prefers the work computer over the AI computer", () => {
    const bot = { id: "a", name: "Ada", handle: null, machineId: "mac", workMachineId: "pc" };
    expect(botWorkMachineId(bot)).toBe("pc");
    expect(botWorkMachineId({ ...bot, workMachineId: null })).toBe("mac");
    expect(botWorkMachineId({ ...bot, machineId: null, workMachineId: null })).toBeNull();
  });

  it("matches active Synara connectors by hostname or name", () => {
    const machines = [
      { id: "mac", name: "Studio", online: true, hostname: "MacBook.local" },
      { id: "pc", name: "office-pc", online: true, hostname: null },
      { id: "nas", name: "nas", online: true, hostname: null },
      { id: "old", name: "old-box", online: false, hostname: null },
    ];
    const connectors = [
      { label: "Synara · macbook", status: "active" },
      { label: "Synara · OFFICE-PC.local", status: "active" },
      { label: "Synara · old-box", status: "error" },
      { label: "nas", status: "active" },
    ];
    expect([...synaraConnectedMachineIds(machines, connectors)]).toEqual(["mac", "pc"]);
  });
});
