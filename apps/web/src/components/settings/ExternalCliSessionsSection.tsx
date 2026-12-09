// FILE: ExternalCliSessionsSection.tsx
// Purpose: Settings › Devices: the Claude Code and Codex CLI sessions running outside
//          Synara on this computer (#101), with their state and last activity, and an
//          action that imports one as a thread (D9).
// Layer: Settings UI components
// Exports: ExternalCliSessionsSection, sortExternalCliSessions

import type { ExternalCliSession } from "@synara/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";

import { useTranslation } from "~/i18n";
import { formatRelativeTime } from "~/lib/relativeTime";
import { serverSettingsQueryOptions } from "~/lib/serverReactQuery";
import { ensureNativeApi } from "~/nativeApi";
import { useStore } from "~/store";
import { toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { SettingsListRow, SettingsSection } from "./SettingsPanelPrimitives";

// Matches the server's scan interval (EXTERNAL_CLI_SESSIONS_POLL_INTERVAL).
// ponytail: polls `externalCliSessions.list`; switch to `.subscribe` if 5s lag matters.
const EXTERNAL_CLI_SESSIONS_REFETCH_MS = 5_000;

const PROVIDER_LABELS: Record<ExternalCliSession["provider"], string> = {
  claude: "Claude Code",
  codex: "Codex",
};

/** Working sessions first, then the most recently active. */
export function sortExternalCliSessions(
  sessions: ReadonlyArray<ExternalCliSession>,
): ExternalCliSession[] {
  return sessions.toSorted(
    (a, b) =>
      Number(b.state === "working") - Number(a.state === "working") ||
      b.lastWriteAt.localeCompare(a.lastWriteAt),
  );
}

export function ExternalCliSessionsSection() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const enabled = useQuery(serverSettingsQueryOptions()).data?.externalCliSessionsEnabled === true;
  const sessions = useQuery({
    queryKey: ["externalCliSessions", "list"],
    queryFn: async () => {
      const list = ensureNativeApi().externalCliSessions?.list;
      if (!list) throw new Error("External CLI sessions are unavailable.");
      return (await list()).sessions;
    },
    enabled,
    refetchInterval: EXTERNAL_CLI_SESSIONS_REFETCH_MS,
  });
  const syncShellSnapshot = useStore((store) => store.syncServerShellSnapshot);
  // Only the session id is sent; the server resolves it to the transcript it listed.
  const importSession = useMutation({
    mutationFn: async (sessionId: string) => {
      const api = ensureNativeApi();
      if (!api.externalCliSessions) throw new Error("External CLI sessions are unavailable.");
      const result = await api.externalCliSessions.import({ sessionId });
      // Hydrate the new project/thread before opening it.
      syncShellSnapshot(await api.orchestration.getShellSnapshot());
      return result;
    },
    onSuccess: (result) => {
      toastManager.add({
        type: "success",
        title: t(
          result.status === "already-present"
            ? "settings:externalCliSessionAlreadyImported"
            : "settings:externalCliSessionImported",
        ),
      });
      if (result.threadId) {
        void navigate({ to: "/$threadId", params: { threadId: result.threadId } });
      }
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: t("settings:externalCliSessionImportFailed"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    },
  });

  // Every value below is rendered as plain text: the labels come from other apps' folders.
  let rows;
  if (!enabled) {
    rows = (
      <SettingsListRow
        title={t("settings:externalCliSessionsOff")}
        actions={
          <Button
            size="xs"
            shape="capsule"
            variant="subtle"
            onClick={() => void navigate({ to: "/settings", search: { section: "privacy" } })}
          >
            {t("settings:externalCliSessionsOpenPrivacy")}
          </Button>
        }
      />
    );
  } else if (sessions.isError) {
    rows = <SettingsListRow title={t("settings:externalCliSessionsLoadFailed")} />;
  } else if (sessions.data?.length === 0) {
    rows = <SettingsListRow title={t("settings:externalCliSessionsEmpty")} />;
  } else {
    rows = sortExternalCliSessions(sessions.data ?? []).map((session) => (
      <SettingsListRow
        key={session.id}
        title={session.projectLabel ?? t("settings:externalCliSessionNoFolder")}
        description={[
          PROVIDER_LABELS[session.provider],
          t(
            session.state === "working"
              ? "settings:externalCliSessionWorking"
              : "settings:externalCliSessionDone",
          ),
          formatRelativeTime(session.lastWriteAt, sessions.dataUpdatedAt),
        ].join(" · ")}
        actions={
          <Button
            size="xs"
            shape="capsule"
            variant="subtle"
            disabled={importSession.isPending}
            onClick={() => importSession.mutate(session.id)}
          >
            {t("settings:externalCliSessionImport")}
          </Button>
        }
      />
    ));
  }

  return <SettingsSection title="settings:externalCliSessions">{rows}</SettingsSection>;
}
