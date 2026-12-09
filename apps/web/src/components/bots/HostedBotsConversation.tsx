// FILE: HostedBotsConversation.tsx
// Purpose: Conversations tab of the Bots agent detail (BOT-61): reads one workspace channel
//          page by page over `server.readHostedBots` and shows every message as plain text.
//          "Load earlier" asks for the page before the oldest one loaded; there is no
//          virtualization and no follow-to-bottom (this is not the chat transcript).
// Layer: Bots UI component
// Exports: HostedBotsConversation

import type { HostedBotsChannel, HostedBotsMessage } from "@synara/contracts";
import { useQueries } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useTranslation } from "~/i18n";
import { hostedBotsQueryOptions } from "~/lib/serverReactQuery";
import { cn } from "~/lib/utils";
import { DEFAULT_TIMESTAMP_FORMAT } from "../../appSettings";
import { formatShortDateTimestamp } from "../../timestampFormat";

/**
 * Conversations of the agent's workspace. The read model has no agent-to-conversation link,
 * so the tab offers the channels the owner belongs to and highlights the agent's own messages.
 */
export function HostedBotsConversation({
  connectorId,
  agentName,
  channels,
}: {
  connectorId: string | null;
  agentName: string;
  channels: readonly HostedBotsChannel[];
}) {
  const { t } = useTranslation();
  const readable = channels.filter((channel) => channel.member);
  const [chosenId, setChosenId] = useState<string | null>(null);
  const conversationId =
    readable.find((channel) => channel.id === chosenId)?.id ?? readable[0]?.id ?? null;

  if (!conversationId) {
    return <p className="text-ui-sm text-muted-foreground">{t("bots:hostedConversationNone")}</p>;
  }
  return (
    <div className="flex flex-col gap-3" data-slot="hosted-bots-conversation">
      {readable.length > 1 ? (
        <div
          role="group"
          aria-label={t("bots:hostedConversationChannels")}
          className="flex flex-wrap gap-1"
        >
          {readable.map((channel) => (
            <Button
              key={channel.id}
              size="xs"
              variant={channel.id === conversationId ? "secondary" : "ghost"}
              aria-pressed={channel.id === conversationId}
              onClick={() => setChosenId(channel.id)}
            >
              <span className="min-w-0 truncate">#{channel.name}</span>
            </Button>
          ))}
        </div>
      ) : null}
      <HostedBotsConversationPages
        key={conversationId}
        connectorId={connectorId}
        conversationId={conversationId}
        agentName={agentName}
      />
    </div>
  );
}

/** Accumulated pages of one conversation: index 0 is the newest page. */
function HostedBotsConversationPages({
  connectorId,
  conversationId,
  agentName,
}: {
  connectorId: string | null;
  conversationId: string;
  agentName: string;
}) {
  const { t } = useTranslation();
  // `before` cursor of every older page requested so far, oldest last.
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const pages = useQueries({
    queries: [undefined, ...cursors].map((before) =>
      hostedBotsQueryOptions.conversation(connectorId, conversationId, before),
    ),
  });

  const newest = pages[0]!;
  if (newest.isPending) {
    return (
      <div role="status" className="flex items-center gap-2 text-ui-sm">
        <Spinner className="size-4" />
        {t("bots:hostedConversationLoading")}
      </div>
    );
  }
  if (newest.isError) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" className="text-ui-sm text-destructive">
          {t("bots:hostedConversationFailed")}
        </p>
        <Button
          size="xs"
          variant="outline"
          disabled={newest.isFetching}
          onClick={() => void newest.refetch()}
        >
          {t("bots:hostedWorkspaceReload")}
        </Button>
      </div>
    );
  }

  const oldest = pages[pages.length - 1]!;
  const nextBefore = oldest.data?.nextBefore ?? null;
  // Pages arrive newest first; each page lists its messages oldest first.
  const messages: HostedBotsMessage[] = [];
  for (let index = pages.length - 1; index >= 0; index -= 1) {
    messages.push(...(pages[index]?.data?.messages ?? []));
  }

  return (
    <div className="flex flex-col gap-2">
      {oldest.isError ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {t("bots:hostedConversationFailed")}
        </p>
      ) : null}
      {oldest.isPending || oldest.isError || nextBefore ? (
        <Button
          size="xs"
          variant="ghost"
          className="self-start"
          disabled={oldest.isFetching}
          onClick={() => {
            if (oldest.isError) {
              void oldest.refetch();
            } else if (nextBefore && !cursors.includes(nextBefore)) {
              setCursors([...cursors, nextBefore]);
            }
          }}
        >
          {oldest.isFetching ? <Spinner className="size-3.5" /> : null}
          {t("bots:hostedConversationLoadEarlier")}
        </Button>
      ) : null}
      {messages.length ? (
        <ol className="flex flex-col gap-2" aria-label={t("bots:hostedConversationMessages")}>
          {messages.map((message) => (
            <HostedBotsMessageRow
              key={message.id}
              message={message}
              fromAgent={message.authorKind === "agent" && message.authorName === agentName}
            />
          ))}
        </ol>
      ) : (
        <p className="text-ui-sm text-muted-foreground">{t("bots:hostedConversationEmpty")}</p>
      )}
    </div>
  );
}

/** Untrusted remote text: rendered as text nodes only, never markdown or HTML. */
function HostedBotsMessageRow({
  message,
  fromAgent,
}: {
  message: HostedBotsMessage;
  fromAgent: boolean;
}) {
  const sentAt = formatSentAt(message.createdAt);
  return (
    <li
      data-message-id={message.id}
      className={cn(
        "rounded-xl border border-border/60 px-3 py-2",
        fromAgent && "border-border bg-muted/40",
      )}
    >
      <div className="flex min-w-0 items-baseline gap-2 text-ui-sm text-muted-foreground">
        <span className="min-w-0 truncate font-medium text-foreground">
          {message.authorName || "?"}
        </span>
        {sentAt ? <span className="shrink-0 tabular-nums">{sentAt}</span> : null}
      </div>
      <p className="mt-1 whitespace-pre-wrap break-words text-ui">{message.text}</p>
    </li>
  );
}

/** Remote timestamps are untrusted: anything that is not a valid date is left out. */
function formatSentAt(value: string | null): string | null {
  if (!value || Number.isNaN(Date.parse(value))) return null;
  return formatShortDateTimestamp(value, DEFAULT_TIMESTAMP_FORMAT);
}
