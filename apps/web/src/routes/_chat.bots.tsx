import { createFileRoute } from "@tanstack/react-router";
import { HostedBotsView } from "~/components/bots/HostedBotsView";

export const Route = createFileRoute("/_chat/bots")({
  validateSearch: (search: Record<string, unknown>): { agent?: string } =>
    typeof search.agent === "string" && search.agent ? { agent: search.agent } : {},
  component: HostedBotsView,
});
