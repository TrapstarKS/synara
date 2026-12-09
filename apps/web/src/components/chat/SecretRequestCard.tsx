import { SECRET_REQUEST_VALUE_MAX_BYTES, type SecretRequest } from "@synara/contracts";
import { useEffect, useState } from "react";
import { useTranslation } from "~/i18n";
import { Key01Icon } from "~/lib/icons";
import { ensureNativeApi } from "~/nativeApi";
import { useSecretRequestStore } from "~/secretRequestStore";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/**
 * An agent's request for a secret (#144). The typed value stays in this
 * component's state until it is sent, outside the transcript and every store.
 * Label and reason are agent-supplied text: rendered as plain text only.
 */
export function SecretRequestCard({ request }: { request: SecretRequest }) {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Hide at expiry even if the server's "expired" update never arrives.
  useEffect(() => {
    const timeout = window.setTimeout(
      () => useSecretRequestStore.getState().remove(request.id),
      Math.max(0, Date.parse(request.expiresAt) - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [request.id, request.expiresAt]);

  const settle = async (action: "fulfill" | "cancel") => {
    setBusy(true);
    setError(null);
    try {
      const api = ensureNativeApi().secretRequest;
      if (action === "fulfill") await api.fulfill({ id: request.id, value });
      else await api.cancel({ id: request.id });
      setValue("");
      useSecretRequestStore.getState().remove(request.id);
    } catch {
      setError(
        action === "fulfill"
          ? t("chat:secretRequestSendFailed")
          : t("chat:secretRequestCancelFailed"),
      );
      setBusy(false);
    }
  };

  return (
    <form
      aria-label={t("chat:secretRequestFormLabel", { value0: request.label })}
      className="mb-2 space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-ui leading-snug"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (value) void settle("fulfill");
      }}
    >
      <div className="flex items-start gap-2">
        <Key01Icon
          className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-300"
          aria-hidden="true"
        />
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium break-words" dir="auto">
            {request.label}
          </p>
          <p className="whitespace-pre-wrap break-words text-muted-foreground" dir="auto">
            {request.reason}
          </p>
        </div>
      </div>
      <Input
        type="password"
        value={value}
        maxLength={SECRET_REQUEST_VALUE_MAX_BYTES}
        autoComplete="off"
        spellCheck={false}
        disabled={busy}
        aria-label={t("chat:secretRequestValue", { value0: request.label })}
        onChange={(event) => setValue(event.target.value)}
      />
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-sm text-muted-foreground">{t("chat:secretRequestHint")}</span>
        <div className="flex shrink-0 gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void settle("cancel")}
          >
            {t("common:form_cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={busy || !value}>
            {t("chat:send")}
          </Button>
        </div>
      </div>
    </form>
  );
}
