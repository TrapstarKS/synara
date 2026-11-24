import type {
  ServerStorageItem,
  StorageCategoryId,
  StorageProtectionReason,
} from "@synara/contracts";
import { formatBytes } from "@synara/shared/formatBytes";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { DisclosureChevron } from "~/components/ui/DisclosureChevron";
import { DisclosureRegion } from "~/components/ui/DisclosureRegion";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { useTranslation } from "~/i18n";
import { RotateCcwIcon } from "~/lib/icons";
import {
  isStorageConnectionError,
  serverQueryKeys,
  serverStorageQueryOptions,
} from "~/lib/serverReactQuery";
import { cn } from "~/lib/utils";
import { ensureNativeApi } from "~/nativeApi";
import { SettingsSegmentedControl } from "./SettingControls";
import { SettingsCard, SettingsEmptyState, SettingsSectionShell } from "./SettingsPanelPrimitives";

const CATEGORY_LABELS: Record<StorageCategoryId, string> = {
  worktrees: "settings:storageCategoryWorktrees",
  conversations: "settings:storageCategoryConversations",
  logs: "settings:storageCategoryLogs",
  caches: "settings:storageCategoryCaches",
  snapshots: "settings:storageCategorySnapshots",
  other: "settings:storageCategoryOther",
};

const CATEGORY_COLORS: Record<StorageCategoryId, string> = {
  worktrees: "bg-primary",
  conversations: "bg-blue-500",
  logs: "bg-amber-500",
  caches: "bg-emerald-500",
  snapshots: "bg-violet-500",
  other: "bg-muted-foreground",
};

const PROTECTION_LABELS: Record<StorageProtectionReason, string> = {
  active: "settings:storageProtectedActive",
  unowned: "settings:storageProtectedUnowned",
  dirty: "settings:storageProtectedDirty",
  detached: "settings:storageProtectedDetached",
  locked: "settings:storageProtectedLocked",
  recent: "settings:storageProtectedRecent",
  "read-only": "settings:storageProtectedReadOnly",
  unavailable: "settings:storageProtectedUnavailable",
};

const AGE_OPTIONS = [
  { value: "30", label: "settings:storageAge30" },
  { value: "60", label: "settings:storageAge60" },
  { value: "90", label: "settings:storageAge90" },
] as const;

export function StorageSettingsPanel({ active }: { readonly active: boolean }) {
  const { t, formatLocale } = useTranslation();
  const client = useQueryClient();
  const [inactiveDays, setInactiveDays] = useState<30 | 60 | 90>(30);
  const [expanded, setExpanded] = useState<ReadonlySet<StorageCategoryId>>(new Set());
  const [preview, setPreview] = useState<{
    scanId: string;
    items: readonly ServerStorageItem[];
  } | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [acknowledged, setAcknowledged] = useState(false);
  const [invalidPreview, setInvalidPreview] = useState<string | null>(null);
  const [limits, setLimits] = useState<Partial<Record<StorageCategoryId, number>>>({});
  const usage = useQuery({ ...serverStorageQueryOptions({ inactiveDays }), enabled: active });
  const cleanup = useMutation({
    mutationFn: (input: { scanId: string; itemIds: string[] }) =>
      ensureNativeApi().server.cleanupStorage(input),
    retry: false,
    onError: async (_error, { scanId }) => {
      setInvalidPreview(scanId);
      setPreview(null);
      setAcknowledged(false);
      await client.invalidateQueries({ queryKey: serverQueryKeys.storageRoot() });
    },
    onSuccess: async () => {
      setPreview(null);
      await client.invalidateQueries({ queryKey: serverQueryKeys.storageRoot() });
      await client.invalidateQueries({
        queryKey: serverQueryKeys.worktrees(),
        refetchType: "none",
      });
    },
  });
  const data = usage.data;
  const eligibleItems = preview?.items ?? [];
  const selectedItems = eligibleItems.filter((item) => selected.has(item.id));
  const selectedBytes = selectedItems.reduce((total, item) => total + item.bytes, 0);
  const dateLabel = (value: string) =>
    new Intl.DateTimeFormat(formatLocale, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(value));

  if (!active) return null;

  const canReview =
    !!data &&
    data.scanId !== invalidPreview &&
    !usage.isError &&
    !usage.isFetching &&
    !cleanup.isPending;
  const openPreview = (category?: StorageCategoryId) => {
    if (!data || !canReview) return;
    const items = data.items
      .filter((item) => item.canDelete && (!category || item.category === category))
      .sort((a, b) => b.bytes - a.bytes);
    if (!items.length) return;
    cleanup.reset();
    setPreview({ scanId: data.scanId, items });
    setSelected(new Set(items.slice(0, 500).map((item) => item.id)));
    setAcknowledged(false);
  };
  const toggleSelected = (item: ServerStorageItem, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (checked && next.size < 500) next.add(item.id);
      else next.delete(item.id);
      return next;
    });
  };

  return (
    <div className="space-y-6">
      <SettingsSectionShell
        id="setting-storage-usage"
        title="settings:storageDiskUsed"
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={usage.isFetching || cleanup.isPending || preview !== null}
            onClick={() => void usage.refetch()}
          >
            <RotateCcwIcon
              className={cn(
                "size-4",
                usage.isFetching && "animate-spin motion-reduce:animate-none",
              )}
            />
            {t("settings:storageRefresh")}
          </Button>
        }
      >
        <SettingsCard divided={false} className="space-y-5 p-4">
          <p className="text-ui text-muted-foreground">{t("settings:storageScope")}</p>
          {usage.isError ? (
            <p role="alert" className="text-ui text-destructive">
              {t(
                usage.error.message.includes("Owner authorization")
                  ? "settings:storageOwnerRequired"
                  : isStorageConnectionError(usage.error)
                    ? "settings:storageConnectionLost"
                    : "settings:storageLoadFailed",
              )}
            </p>
          ) : null}
          {!data ? (
            <SettingsEmptyState layout="status">
              {t(usage.isPending ? "settings:storageScanning" : "settings:storageNoData")}
            </SettingsEmptyState>
          ) : (
            <>
              <div className="flex flex-wrap items-end justify-between gap-2">
                <div className="min-w-0 text-ui-sm text-muted-foreground">
                  <p>{t("settings:storageCheckedAt", { time: dateLabel(data.scannedAt) })}</p>
                  <p className="mt-1 break-all font-mono text-ui-xs">{data.rootPath}</p>
                </div>
                <strong className="text-ui-lg tabular-nums">
                  {data.truncated
                    ? t("settings:storageAtLeast", { size: formatBytes(data.totalBytes) })
                    : formatBytes(data.totalBytes)}
                </strong>
              </div>
              <div
                className="flex h-3 overflow-hidden rounded-full bg-muted"
                role="img"
                aria-label={t("settings:storageBreakdown")}
              >
                {data.categories.map((category) =>
                  category.totalBytes > 0 ? (
                    <div
                      key={category.id}
                      className={CATEGORY_COLORS[category.id]}
                      style={{
                        width: `${data.totalBytes > 0 ? (category.totalBytes / data.totalBytes) * 100 : 0}%`,
                      }}
                      title={`${t(CATEGORY_LABELS[category.id])}: ${formatBytes(category.totalBytes)}`}
                    />
                  ) : null,
                )}
              </div>
              <div className="flex flex-wrap gap-x-5 gap-y-2 text-ui-sm text-muted-foreground">
                {data.categories.map((category) => (
                  <span key={category.id} className="inline-flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={cn("size-2.5 shrink-0 rounded-sm", CATEGORY_COLORS[category.id])}
                    />
                    {t(CATEGORY_LABELS[category.id])}
                    <span className="tabular-nums">{formatBytes(category.totalBytes)}</span>
                  </span>
                ))}
              </div>
              {data.truncated ? (
                <p role="status" className="text-ui-sm text-muted-foreground">
                  {t("settings:storageScanLimited")}
                </p>
              ) : null}
            </>
          )}
        </SettingsCard>
      </SettingsSectionShell>

      <SettingsSectionShell id="setting-storage-cleanup" title="settings:storageCleanup">
        <SettingsCard divided={false} className="space-y-4 p-4">
          <p className="text-ui text-muted-foreground">{t("settings:storageCleanupDescription")}</p>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <fieldset
              disabled={cleanup.isPending || preview !== null}
              className="min-w-0 disabled:opacity-60"
            >
              <SettingsSegmentedControl
                value={String(inactiveDays) as "30" | "60" | "90"}
                options={AGE_OPTIONS}
                ariaLabel={t("settings:storageInactiveFor")}
                onValueChange={(value) => {
                  if (!cleanup.isPending && preview === null)
                    setInactiveDays(Number(value) as 30 | 60 | 90);
                }}
              />
            </fieldset>
            <Button
              size="sm"
              variant="outline"
              disabled={!canReview || !data?.items.some((item) => item.canDelete)}
              onClick={() => openPreview()}
            >
              {t("settings:storageFreeUpSpace")}
            </Button>
          </div>
          {data ? (
            <p className="text-ui-sm text-muted-foreground">
              {t("settings:storageReclaimable", { size: formatBytes(data.reclaimableBytes) })}
            </p>
          ) : null}
          {cleanup.isError ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {t("settings:storageReviewAgain")}
            </p>
          ) : null}
          {cleanup.isSuccess ? (
            <p role="status" className="text-ui-sm">
              {t("settings:storageCleanupResult", {
                size: formatBytes(cleanup.data.freedBytes),
                count: cleanup.data.deletedIds.length,
                skipped: cleanup.data.skippedIds.length,
              })}
            </p>
          ) : null}
        </SettingsCard>
      </SettingsSectionShell>

      {data?.categories.map((category) => {
        const open = expanded.has(category.id);
        const items = data.items
          .filter((item) => item.category === category.id)
          .sort((a, b) => b.bytes - a.bytes);
        const limit = limits[category.id] ?? 40;
        return (
          <SettingsCard key={category.id} divided={false}>
            <button
              className="flex w-full items-center gap-3 rounded-xl p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-expanded={open}
              aria-controls={`storage-${category.id}-details`}
              onClick={() =>
                setExpanded((current) => {
                  const next = new Set(current);
                  if (next.has(category.id)) next.delete(category.id);
                  else next.add(category.id);
                  return next;
                })
              }
            >
              <DisclosureChevron open={open} className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 text-ui font-medium">
                {t(CATEGORY_LABELS[category.id])}
              </span>
              <span className="text-ui-sm tabular-nums text-muted-foreground">
                {formatBytes(category.totalBytes)}
              </span>
            </button>
            <DisclosureRegion open={open}>
              <div
                id={`storage-${category.id}-details`}
                className="max-h-80 overflow-y-auto border-t border-border px-4 pb-3"
              >
                {items.length === 0 ? (
                  <p className="py-3 text-ui-sm text-muted-foreground">
                    {t("settings:storageEmptyCategory")}
                  </p>
                ) : (
                  items.slice(0, limit).map((item) => (
                    <div
                      key={item.id}
                      className="flex items-start justify-between gap-3 border-b border-border py-3 last:border-0"
                    >
                      <div className="min-w-0">
                        <p className="break-words text-ui-sm font-medium">{item.name}</p>
                        <p className="mt-1 break-all font-mono text-ui-xs text-muted-foreground">
                          {item.path}
                        </p>
                        <p className="mt-1 text-ui-xs text-muted-foreground">
                          {t(
                            item.canDelete
                              ? "settings:storageCanClean"
                              : PROTECTION_LABELS[item.reason ?? "read-only"],
                          )}
                        </p>
                        {item.lastModifiedAt ? (
                          <p className="mt-1 text-ui-xs text-muted-foreground">
                            {t("settings:storageLastModified", {
                              time: dateLabel(item.lastModifiedAt),
                            })}
                          </p>
                        ) : null}
                      </div>
                      <span className="shrink-0 text-ui-sm tabular-nums text-muted-foreground">
                        {formatBytes(item.bytes)}
                      </span>
                    </div>
                  ))
                )}
                {items.some((item) => item.canDelete) && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canReview}
                    onClick={() => openPreview(category.id)}
                  >
                    {t("settings:storageReviewCategory", {
                      size: formatBytes(category.reclaimableBytes),
                    })}
                  </Button>
                )}
                {items.length > limit && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      setLimits((current) => ({ ...current, [category.id]: limit + 40 }))
                    }
                  >
                    {t("settings:storageShowMore", { count: Math.min(40, items.length - limit) })}
                  </Button>
                )}
              </div>
            </DisclosureRegion>
          </SettingsCard>
        );
      })}

      <AlertDialog
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open && !cleanup.isPending) setPreview(null);
        }}
      >
        <AlertDialogPopup className="max-w-xl">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings:storageFreeUpSpace")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings:storageConfirmDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="min-h-0 space-y-4 overflow-y-auto px-4 py-3">
            <p className="text-ui-sm font-medium">
              {t("settings:storageSelected", {
                count: selectedItems.length,
                size: formatBytes(selectedBytes),
              })}
            </p>
            <div className="max-h-72 space-y-3 overflow-y-auto rounded-xl border border-border p-3">
              {eligibleItems.map((item) => (
                <label key={item.id} className="flex cursor-pointer items-start gap-3">
                  <Checkbox
                    checked={selected.has(item.id)}
                    disabled={cleanup.isPending || (!selected.has(item.id) && selected.size >= 500)}
                    onCheckedChange={(checked) => toggleSelected(item, checked)}
                    aria-label={t("settings:storageSelectItem", { name: item.path })}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-ui-sm">{item.name}</span>
                    <span className="mt-1 block break-all font-mono text-ui-xs text-muted-foreground">
                      {item.path}
                    </span>
                  </span>
                  <span className="shrink-0 text-ui-sm tabular-nums text-muted-foreground">
                    {formatBytes(item.bytes)}
                  </span>
                </label>
              ))}
            </div>
            {eligibleItems.length > 500 ? (
              <p className="text-ui-sm text-muted-foreground">
                {t("settings:storageSelectionLimit")}
              </p>
            ) : null}
            <label className="flex cursor-pointer items-center gap-3 text-ui-sm">
              <Checkbox
                checked={acknowledged}
                disabled={cleanup.isPending}
                onCheckedChange={setAcknowledged}
              />
              {t("settings:storageCannotUndo")}
            </label>
          </div>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={cleanup.isPending}
              render={<Button variant="outline" size="sm" />}
            >
              {t("common:form_cancel")}
            </AlertDialogClose>
            <Button
              size="sm"
              variant="destructive"
              disabled={!acknowledged || selectedItems.length === 0 || cleanup.isPending}
              onClick={() => {
                if (preview)
                  cleanup.mutate({
                    scanId: preview.scanId,
                    itemIds: selectedItems.map((item) => item.id),
                  });
              }}
            >
              {t(
                cleanup.isPending ? "settings:storageCleaning" : "settings:storageDeleteSelected",
                { count: selectedItems.length },
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
