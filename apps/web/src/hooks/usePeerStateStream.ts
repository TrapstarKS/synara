// FILE: usePeerStateStream.ts
// Purpose: Follow companion peer state over `peers.subscribe` so lists poll
// only while the stream is down.
// Layer: Web query invalidation hook

import { useEffect, useEffectEvent, useState } from "react";

import { readNativeApi } from "../nativeApi";

/** Returns whether the stream is live; `onChange` runs for every new peer snapshot. */
export function usePeerStateStream(enabled: boolean, onChange: () => void): boolean {
  const [live, setLive] = useState(false);
  const changed = useEffectEvent(onChange);

  useEffect(() => {
    if (!enabled) return;
    const unsubscribe = readNativeApi()?.peers?.onStateChange?.((event) => {
      setLive(event !== null);
      if (event?.type === "snapshot") changed();
    });
    return () => {
      unsubscribe?.();
      setLive(false);
    };
  }, [enabled]);

  return live;
}
