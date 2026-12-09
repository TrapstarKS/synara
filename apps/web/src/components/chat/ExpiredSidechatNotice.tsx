import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { useTranslation } from "~/i18n";

/** Status line above a composer that cannot send, with an optional action beside it. */
export function ComposerReadOnlyNotice({
  message,
  action,
}: {
  readonly message: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <div
      className="mb-2 flex items-center justify-between gap-3 rounded-xl border border-[color:var(--color-border-light)] bg-[var(--color-background-elevated-primary-opaque)] px-3 py-2 text-ui"
      role="status"
    >
      <span className="min-w-0 text-[var(--color-text-foreground-secondary)]">{message}</span>
      {action}
    </div>
  );
}

export function ExpiredSidechatNotice({ onStartNew }: { readonly onStartNew: () => void }) {
  const { t } = useTranslation();

  return (
    <ComposerReadOnlyNotice
      message={t("chat:thisSideChatExpiredAfterAPeriodOfInactivity")}
      action={
        <Button type="button" variant="outline" size="sm" onClick={onStartNew}>
          {t("chat:startNew")}
        </Button>
      }
    />
  );
}

/** A peer computer's thread while that computer is offline: last known state, no sending. */
export function OfflinePeerComputerNotice({ computerName }: { readonly computerName: string }) {
  const { t } = useTranslation();

  return (
    <ComposerReadOnlyNotice
      message={t("chat:peerComputerOfflineReadOnly", { computer: computerName })}
    />
  );
}
