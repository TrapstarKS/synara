import { SECRET_VALUE_MAX_LENGTH, ThreadId } from "@synara/contracts";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { useEnvironmentApi } from "~/lib/peers/EnvironmentApiProvider";
import { SecretField, useSecretField } from "./SecretField";
import { LiveStatusSpinner } from "~/components/ui/spinner";
import { useTranslation } from "~/i18n";
import { readExecutionContext } from "~/lib/hosts/executionContext";
import { ExternalLinkIcon, GitHubIcon, LockIcon } from "~/lib/icons";
import { openExternalLink } from "~/lib/linkChips";
import { parseGitHubItemUrl } from "~/lib/linkContextMenu";
import { settleAttempt } from "~/lib/settle";
import { ensureNativeApi } from "~/nativeApi";
import type { WorkLogSecretRequest } from "~/workLog";

const STATUS_TEXT = {
  saved: "chat:issueCredentialSaved",
  declined: "chat:issueCredentialDeclined",
  cancelled: "chat:issueCredentialClosed",
  timed_out: "chat:issueCredentialExpired",
} as const;

export function WorkLogSecretRequestCard(props: {
  request: WorkLogSecretRequest;
  threadId: string | null | undefined;
}) {
  const { t } = useTranslation();
  const { request, threadId } = props;
  const context = readExecutionContext();
  const local =
    useEnvironmentApi().kind === "local" &&
    context?.remote === null &&
    !context.remoteHostId &&
    context.controller.environmentId === context.execution.environmentId;
  const issue = parseGitHubItemUrl(request.url);
  const url =
    issue?.kind === "issue" && Number.isSafeInteger(issue.number) && issue.number > 0
      ? `https://github.com/${issue.repository}/issues/${issue.number}`
      : null;
  const target =
    url && url === request.url && issue ? `${issue.repository} #${issue.number}` : null;
  const title = t("chat:issueCredentialTitle");

  return (
    <section
      className="my-1 w-full max-w-md min-w-0 rounded-2xl border border-border bg-[var(--color-background-elevated-primary)] p-3.5 text-ui text-foreground [overflow-wrap:anywhere]"
      aria-label={title}
    >
      <div className="flex items-center gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-secondary">
          <GitHubIcon className="size-5" />
        </span>
        <div className="min-w-0">
          <h3 className="font-semibold">{title}</h3>
          {target && url ? (
            <Button
              type="button"
              variant="link"
              size="chip"
              className="max-w-full gap-1 p-0 text-left font-normal whitespace-normal text-muted-foreground hover:text-foreground"
              aria-label={t("chat:issueCredentialOpen", { target })}
              onClick={() => openExternalLink(url)}
            >
              <span className="min-w-0">{target}</span>
              <ExternalLinkIcon className="size-3" aria-hidden />
            </Button>
          ) : null}
        </div>
      </div>
      {!request.status && local && threadId && target ? (
        <IssueCredentialForm
          key={JSON.stringify([threadId, request.requestId, target])}
          threadId={threadId}
          requestId={request.requestId}
        />
      ) : (
        <p role="status" className="mt-2 text-ui-sm text-muted-foreground">
          {t(
            request.status
              ? STATUS_TEXT[request.status]
              : !local
                ? "chat:issueCredentialLocal"
                : "chat:issueCredentialUnavailable",
          )}
        </p>
      )}
    </section>
  );
}

function IssueCredentialForm({ threadId, requestId }: { threadId: string; requestId: string }) {
  const { t } = useTranslation();
  const field = useSecretField();
  const [pending, setPending] = useState<"save" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const submit = async (action: "save" | "decline") => {
    if (!field.input.current || pending) return;
    const secret = field.take().trim();
    if (action === "save" && !secret) return;
    if (
      action === "save" &&
      (secret.length > SECRET_VALUE_MAX_LENGTH ||
        !/^(?:github_pat_[A-Za-z0-9_]+|ghp_[A-Za-z0-9]+)$/.test(secret))
    ) {
      setError("chat:issueCredentialInvalid");
      return;
    }
    setPending(action);
    setError(null);
    await settleAttempt(
      async () => {
        await ensureNativeApi().secretRequest.answer({
          threadId: ThreadId.makeUnsafe(threadId),
          requestId,
          answer: action === "save" ? { type: "save", secret } : { type: "decline" },
        });
        setResult(action === "save" ? STATUS_TEXT.saved : STATUS_TEXT.declined);
      },
      (cause) => {
        if (cause instanceof Error && cause.message.includes("no longer waiting")) {
          setResult(STATUS_TEXT.cancelled);
        } else {
          setError("chat:issueCredentialFailed");
        }
      },
      () => setPending(null),
    );
  };

  if (result) {
    return (
      <p role="status" className="mt-2 text-ui-sm text-muted-foreground">
        {t(result)}
      </p>
    );
  }

  const label = t("chat:issueCredentialToken");
  return (
    <form
      className="mt-3 space-y-3"
      autoComplete="off"
      aria-busy={pending !== null}
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <p id={field.descriptionId} className="text-ui-sm text-muted-foreground">
        {t("chat:issueCredentialPurpose")}
      </p>
      <SecretField
        field={field}
        label={label}
        placeholder={t("chat:issueCredentialPlaceholder")}
        disabled={pending !== null}
        showLabel={t("chat:issueCredentialShow")}
        hideLabel={t("chat:issueCredentialHide")}
        onMultilinePaste={() => setError("chat:secretRequestSingleLine")}
        onChange={(value) => {
          setError(null);
          return value.trim().length > 0;
        }}
      />
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {t(error)}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="me-auto flex items-center gap-1.5 text-ui-sm text-muted-foreground">
          <LockIcon className="size-3.5 shrink-0" aria-hidden />
          {t("chat:issueCredentialPrivate")}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={pending !== null}
          onClick={() => void submit("decline")}
        >
          {pending === "decline" ? <LiveStatusSpinner className="size-3.5" /> : null}
          {t("chat:issueCredentialDecline")}
        </Button>
        <Button
          type="button"
          onClick={() => void submit("save")}
          size="sm"
          disabled={pending !== null || !field.filled}
        >
          {pending === "save" ? <LiveStatusSpinner className="size-3.5" /> : null}
          {t("chat:issueCredentialRead")}
        </Button>
      </div>
    </form>
  );
}
