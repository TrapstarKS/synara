import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";

import { DevicesPage } from "~/components/devices/DevicesPage";
import type { DevicesThreadOpenTarget } from "~/components/devices/DevicesThreadsSection";
import { devicesThreadHref } from "~/lib/devices/devicesThreads";

function DevicesRouteView() {
  const navigate = useNavigate();
  const openThread = useCallback(
    (target: DevicesThreadOpenTarget) => {
      if (target.environmentId === null) {
        void navigate({ to: "/$threadId", params: { threadId: target.threadId } });
        return;
      }
      // A peer's thread opens through the (environmentId, threadId) route (DEV-43).
      void navigate({ href: devicesThreadHref(target.environmentId, target.threadId) });
    },
    [navigate],
  );
  return <DevicesPage onOpenThread={openThread} />;
}

// Not gated: the Devices page ships to Stable (D19; DEV-70 points "Remote computers" here).
export const Route = createFileRoute("/_chat/devices")({
  component: DevicesRouteView,
});
