// Purpose: The desktop's OS power notice to its owned backend over the private parent IPC channel.
// Layer: Cross-process contracts; the backend decides what (if anything) to reconcile.
import { Schema } from "effect";

export const DesktopPowerIpcMessage = Schema.Struct({
  type: Schema.Literal("synara:desktop-power"),
  state: Schema.Literals(["suspend", "resume"]),
});
export type DesktopPowerIpcMessage = typeof DesktopPowerIpcMessage.Type;
