import { createFileRoute } from "@tanstack/react-router";

import { DevicesPage } from "~/components/devices/DevicesPage";

// Not gated: the Devices page ships to Stable (D19; DEV-70 points "Remote computers" here).
export const Route = createFileRoute("/_chat/devices")({
  component: DevicesPage,
});
