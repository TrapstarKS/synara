import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { useAppSettings } from "~/appSettings";
import { GROUPS_ON } from "~/betaFeatures";
import { BotsDashboard } from "~/components/BotsDashboard";
import { SplashScreen } from "~/components/SplashScreen";

export const Route = createFileRoute("/_chat/bots")({
  beforeLoad: () => {
    if (!GROUPS_ON) throw redirect({ to: "/", replace: true });
  },
  component: BotsRoute,
});

function BotsRoute() {
  const { settings } = useAppSettings();
  const navigate = useNavigate();
  const visible = settings.showGroupsSection;

  useEffect(() => {
    if (!visible) void navigate({ to: "/", replace: true });
  }, [navigate, visible]);

  return visible ? <BotsDashboard /> : <SplashScreen />;
}
