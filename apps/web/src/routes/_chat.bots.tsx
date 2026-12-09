import { createFileRoute } from "@tanstack/react-router";
import { HostedBotsView } from "~/components/bots/HostedBotsView";

export const Route = createFileRoute("/_chat/bots")({
  component: HostedBotsView,
});
