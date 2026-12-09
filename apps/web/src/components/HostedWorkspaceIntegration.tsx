import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef } from "react";
import { normalizeHostedWorkspaceOrigin } from "@synara/shared/hostedWorkspace";

import { useAppSettings } from "~/appSettings";
import { toastManager } from "~/components/ui/toast";
import { useTranslation } from "~/i18n";
import { normalizeHostedWorkspaceUrl } from "~/lib/hostedWorkspaceUrl";

export function HostedWorkspaceIntegration() {
  const { settings, serverSettings, updateSettingsAndWait } = useAppSettings();
  const migratedAddress = useRef(false);
  const navigate = useNavigate();
  const { t } = useTranslation();
  useEffect(() => {
    if (
      !window.desktopBridge ||
      !serverSettings ||
      serverSettings.hostedWorkspaceUrl !== undefined ||
      migratedAddress.current
    )
      return;
    const origin = normalizeHostedWorkspaceOrigin(settings.hostedWorkspaceUrl);
    if (!origin) return;
    migratedAddress.current = true;
    void updateSettingsAndWait({ hostedWorkspaceUrl: origin });
  }, [serverSettings, settings.hostedWorkspaceUrl, updateSettingsAndWait]);
  const open = useCallback(
    (url: string) => {
      const target = normalizeHostedWorkspaceUrl(url);
      const saved = normalizeHostedWorkspaceUrl(settings.hostedWorkspaceUrl);
      if (!target || !saved || new URL(target).origin !== new URL(saved).origin) return false;
      // The native Bots screen replaced the embedded workspace (BOT-69): deep links and
      // notifications of the saved workspace land there instead of a webview.
      void navigate({ to: "/bots" });
      return true;
    },
    [navigate, settings.hostedWorkspaceUrl],
  );

  useEffect(() => {
    const bridge = window.desktopBridge?.hostedWorkspace;
    if (!bridge) return;
    void bridge
      .setNotificationsEnabled(
        Boolean(normalizeHostedWorkspaceUrl(settings.hostedWorkspaceUrl)) &&
          settings.hostedWorkspaceNotifications,
      )
      .catch(() => undefined);
    let active = true;
    const openAndAcknowledge = (url: string) => {
      if (active && open(url)) void bridge.acknowledgeNavigation(url).catch(() => undefined);
    };
    const disposeNavigate = bridge.onNavigate(openAndAcknowledge);
    void bridge
      .getPendingNavigation()
      .then((url) => {
        if (url) openAndAcknowledge(url);
      })
      .catch(() => undefined);
    const disposeNotification = bridge.onNotification((notice) => {
      toastManager.add({
        title: notice.title,
        description: notice.body,
        timeout: 8000,
        data: { allowCrossThreadVisibility: true },
        actionProps: {
          children: t("bots:hostedWorkspaceNotificationOpen"),
          onClick: () => open(notice.url),
        },
      });
    });
    return () => {
      active = false;
      disposeNavigate();
      disposeNotification();
    };
  }, [open, settings.hostedWorkspaceNotifications, settings.hostedWorkspaceUrl, t]);

  return null;
}
