// FILE: SidebarStatusTrailingGlyph.test.tsx
// Purpose: A paired computer's row names its link state, and the name follows the
//          peer state store without a reload (DEV-64, #46).
// Layer: Component rendering tests

import { EnvironmentId } from "@synara/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setLanguagePreference } from "../i18n";
import { usePeerConnectionStates } from "../lib/peers/PeerEnvironmentSubscriptions";
import { resolvePeerThreadStatusPill } from "./Sidebar.logic";
import { SidebarStatusTrailingGlyph } from "./SidebarStatusTrailingGlyph";

const PEER = EnvironmentId.makeUnsafe("env-peer-test");

function renderPeerRowGlyph(): string {
  const pill = resolvePeerThreadStatusPill(
    usePeerConnectionStates.getState().byEnvironmentId[PEER],
  );
  return pill ? renderToStaticMarkup(<SidebarStatusTrailingGlyph status={pill} />) : "";
}

function setPeerState(state: "connecting" | "online" | "reconnecting" | "offline" | "expired") {
  usePeerConnectionStates.setState({ byEnvironmentId: { [PEER]: state } });
}

beforeEach(() => {
  setLanguagePreference("en");
  usePeerConnectionStates.setState(usePeerConnectionStates.getInitialState(), true);
});

afterEach(() => {
  usePeerConnectionStates.setState(usePeerConnectionStates.getInitialState(), true);
  setLanguagePreference("system");
});

describe("peer row status glyph", () => {
  it("follows the peer's state as it changes", () => {
    setPeerState("connecting");
    expect(renderPeerRowGlyph()).toContain('title="Connecting…"');

    setPeerState("online");
    expect(renderPeerRowGlyph()).toBe("");

    setPeerState("reconnecting");
    expect(renderPeerRowGlyph()).toContain('title="Reconnecting…"');

    setPeerState("offline");
    expect(renderPeerRowGlyph()).toContain('title="Offline"');
  });

  it("names a refusal exactly while the pill reads Offline", () => {
    setPeerState("expired");
    const html = renderPeerRowGlyph();
    expect(html).toContain('aria-label="Pairing expired"');
    expect(html).toContain('title="Pairing expired"');
  });
});
