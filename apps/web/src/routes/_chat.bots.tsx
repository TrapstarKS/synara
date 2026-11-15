import { createFileRoute } from "@tanstack/react-router";
import { BotsDashboard } from "~/components/BotsDashboard";

export const Route = createFileRoute("/_chat/bots")({
  component: BotsDashboard,
});
