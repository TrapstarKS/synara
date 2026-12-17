import {
  SECRET_CHECK_TARGETS,
  SECRET_REQUEST_VALUE_MAX_BYTES,
  WS_METHODS,
  type SecretRequest,
} from "@synara/contracts";
import { sealSecretRequestValue } from "@synara/shared/secretRequest";
import { useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { LiveStatusSpinner } from "~/components/ui/spinner";
import { useNowMs } from "~/hooks/useNowMs";
import { useTranslation } from "~/i18n";
import { formatResendCountdown } from "~/lib/accountLogic";
import { ClockIcon, Key01Icon, LockIcon } from "~/lib/icons";
import type { EnvironmentApi } from "~/lib/peers/environmentApi";
import { settleAttempt } from "~/lib/settle";
import { ensureNativeApi } from "~/nativeApi";
import { SecretField, useSecretField } from "./SecretField";

const encoder = new TextEncoder();

export function SecretRequestCard({
  request,
  peer,
  computerName,
  remove,
}: {
  request: SecretRequest;
  peer?: EnvironmentApi | undefined;
  computerName?: string | undefined;
  remove: (id: string) => void;
}) {
  const { t } = useTranslation();
  const field = useSecretField();
  const [busy, setBusy] = useState<"fulfill" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tooLong, setTooLong] = useState(false);
  const expires = Date.parse(request.expiresAt);
  const now = useNowMs(true);
  const active = useRef(false);
  const { id, threadId, target } = request;
  const check =
    typeof target === "string" && Object.hasOwn(SECRET_CHECK_TARGETS, target)
      ? SECRET_CHECK_TARGETS[target]
      : null;
  const delivery = check ? "secretRef" : "file";
  const canSend = !peer || Boolean(request.recipientPublicJwk && globalThis.crypto?.subtle);
  const destination = peer ? computerName || peer.environmentId : t("chat:secretRequestHere");

  useEffect(() => {
    active.current = true;
    const timeout = window.setTimeout(() => remove(id), Math.max(0, expires - Date.now()));
    return () => {
      active.current = false;
      window.clearTimeout(timeout);
    };
  }, [id, expires, remove]);

  if (
    (target !== undefined && !check) ||
    request.status !== "pending" ||
    !Number.isFinite(expires) ||
    expires <= now
  )
    return null;

  const title = check
    ? t("chat:secretCheckTitle", { name: check.name })
    : t("chat:secretRequestTitle");
  const label = check?.name ?? request.label;

  const settle = async (action: "fulfill" | "cancel") => {
    if (busy || Date.now() >= expires) return;
    if (action === "fulfill" && (!field.filled || tooLong || !canSend)) return;
    const entered = field.take();
    const value = check ? entered.trim() : entered;
    if (
      action === "fulfill" &&
      (!value || encoder.encode(value).length > SECRET_REQUEST_VALUE_MAX_BYTES)
    )
      return;
    setBusy(action);
    setTooLong(false);
    setError(null);
    await settleAttempt(
      async () => {
        if (peer) {
          if (action === "fulfill") {
            const sealed = await sealSecretRequestValue(request, value);
            if (!active.current || Date.now() >= expires) return;
            await peer.request(WS_METHODS.secretRequestFulfill, { id, delivery, value: sealed });
          } else {
            await peer.request(WS_METHODS.secretRequestCancel, { id, threadId });
          }
        } else {
          const api = ensureNativeApi().secretRequest;
          if (action === "fulfill") await api.fulfill({ id, delivery, value });
          else await api.cancel({ id });
        }
        if (active.current) remove(id);
      },
      () => {
        setError(
          action === "fulfill" ? "chat:secretRequestSendFailed" : "chat:secretRequestCancelFailed",
        );
        setBusy(null);
      },
    );
  };

  return (
    <form
      aria-label={check ? title : t("chat:secretRequestFormLabel", { value0: label })}
      className="mb-2 min-w-0 space-y-3 rounded-2xl border border-border bg-[var(--color-background-elevated-primary)] p-3.5 text-ui leading-snug text-foreground"
      autoComplete="off"
      aria-busy={busy !== null}
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-secondary">
          {check ? (
            <LockIcon className="size-5" aria-hidden />
          ) : (
            <Key01Icon className="size-5" aria-hidden />
          )}
        </span>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <h3 className="font-semibold">{title}</h3>
            <span className="flex items-center gap-1 text-ui-xs text-muted-foreground tabular-nums">
              <ClockIcon className="size-3.5" aria-hidden />
              {t("chat:secretRequestExpires", {
                time: formatResendCountdown((expires - now) / 1000),
              })}
            </span>
          </div>
          <p className="text-ui-sm wrap-anywhere text-muted-foreground">
            {t("chat:secretRequestDestination")}{" "}
            <bdi className="font-medium text-foreground">{destination}</bdi>
            {peer && canSend && (
              <span className="ms-2 border-s border-border ps-2">
                {t("chat:secretRequestPeerHint")}
              </span>
            )}
          </p>
        </div>
      </div>
      {check ? (
        <code dir="ltr" className="block text-ui-sm wrap-anywhere">
          {check.url}
        </code>
      ) : (
        <div className="space-y-1 border-s-2 border-border ps-3 wrap-anywhere">
          <p className="font-medium" dir="auto">
            {label}
          </p>
          <p className="text-ui-sm whitespace-pre-wrap text-muted-foreground" dir="auto">
            {request.reason}
          </p>
        </div>
      )}
      <p id={field.descriptionId} className="text-ui-sm text-muted-foreground">
        {t(
          !canSend
            ? "chat:secretRequestOnHost"
            : check
              ? "chat:secretCheckPurpose"
              : "chat:secretRequestHint",
        )}
      </p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {canSend && (
          <SecretField
            className="min-w-0 flex-[1_1_13rem]"
            field={field}
            label={t("chat:secretRequestValue", { value0: label })}
            placeholder={t("chat:secretRequestPlaceholder")}
            showLabel={t("chat:secretRequestShow")}
            hideLabel={t("chat:secretRequestHide")}
            disabled={busy !== null}
            invalid={tooLong}
            onMultilinePaste={() => {
              setTooLong(false);
              setError("chat:secretRequestSingleLine");
            }}
            onChange={(value) => {
              setTooLong(encoder.encode(value).length > SECRET_REQUEST_VALUE_MAX_BYTES);
              setError(null);
              return (check ? value.trim() : value).length > 0;
            }}
          />
        )}
        <div className="flex max-w-full flex-wrap justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy !== null}
            onClick={() => void settle("cancel")}
          >
            {busy === "cancel" && <LiveStatusSpinner className="size-3.5" />}
            {t("common:form_cancel")}
          </Button>
          {canSend && (
            <Button
              type="button"
              size="sm"
              disabled={busy !== null || !field.filled || tooLong}
              onClick={() => void settle("fulfill")}
            >
              {busy === "fulfill" && <LiveStatusSpinner className="size-3.5" />}
              {t(check ? "chat:secretCheckOnce" : "chat:secretRequestShare")}
            </Button>
          )}
        </div>
      </div>
      {(error || tooLong) && (
        <p role="alert" className="text-ui-sm text-destructive">
          {tooLong ? t("chat:secretRequestTooLong") : error && t(error)}
        </p>
      )}
    </form>
  );
}
