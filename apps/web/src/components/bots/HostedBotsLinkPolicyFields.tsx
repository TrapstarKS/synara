// FILE: HostedBotsLinkPolicyFields.tsx
// Purpose: The binding dialog's policy part (BOT-111): write grants (off/on with a 1/7/30-day
//          validity), and, in an "Advanced" disclosure, the doc paths, the per-key thread title
//          template and the owner notes (≤4096 characters, with a counter).
// Layer: Bots UI component (controlled; the binding dialog of BOT-110 owns load and save)
// Exports: HostedBotsLinkPolicyFields
// Why: kept apart from HostedBotsLinkDialog so the dialog's project/model/environment part and
//      this part can change independently. The server stays the authority for every field.

import { useId, useState } from "react";

import { ComposerPickerSelectPopup } from "~/components/chat/ComposerPickerMenuPopup";
import { Button } from "~/components/ui/button";
import { DisclosureChevron } from "~/components/ui/DisclosureChevron";
import { DisclosureRegion } from "~/components/ui/DisclosureRegion";
import { Input } from "~/components/ui/input";
import { Select, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { useTranslation } from "~/i18n";
import { TriangleAlertIcon, XIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";

import {
  LINK_POLICY_DEFAULT_GRANT_DAYS,
  LINK_POLICY_DOC_PATHS_MAX,
  LINK_POLICY_GRANT_DAYS,
  LINK_POLICY_GRANT_KEYS,
  LINK_POLICY_OWNER_NOTES_MAX,
  docPathIssue,
  isLinkPolicyGrantActive,
  linkPolicyGrant,
  ownerNotesOverLimit,
  setLinkPolicyGrant,
  titleTemplateIssue,
  type HostedBotsLinkPolicy,
  type LinkPolicyGrantDays,
} from "./hostedBotsLinkPolicy.logic";

// Grant names reuse the labels of the "Linked projects" list (BOT-109).
const GRANT_LABEL_KEYS = {
  tasks: "bots:hostedProjectLinkGrant_tasks",
  interrupt: "bots:hostedProjectLinkGrant_interrupt",
  automations: "bots:hostedProjectLinkGrant_automations",
  memory: "bots:hostedProjectLinkGrant_memory",
  decisions: "bots:hostedProjectLinkGrant_decisions",
  hubs: "bots:hostedProjectLinkGrant_hubs",
} as const;

const DOC_PATH_ISSUE_KEYS = {
  empty: "bots:hostedLinkPolicyDocPathEmpty",
  tooLong: "bots:hostedLinkPolicyDocPathTooLong",
  absolute: "bots:hostedLinkPolicyDocPathAbsolute",
  parent: "bots:hostedLinkPolicyDocPathParent",
} as const;

const TITLE_ISSUE_KEYS = {
  missingKey: "bots:hostedLinkPolicyTitleMissingKey",
  tooLong: "bots:hostedLinkPolicyTitleTooLong",
} as const;

function isGrantDays(value: unknown): value is LinkPolicyGrantDays {
  return LINK_POLICY_GRANT_DAYS.some((days) => days === value);
}

export function HostedBotsLinkPolicyFields({
  value,
  onChange,
  disabled = false,
  defaultAdvancedOpen = false,
  now = Date.now,
}: {
  value: HostedBotsLinkPolicy;
  onChange: (next: HostedBotsLinkPolicy) => void;
  disabled?: boolean;
  defaultAdvancedOpen?: boolean;
  /** Clock for grant validity; tests pass a fixed one. */
  now?: () => number;
}) {
  const { t, formatLocale } = useTranslation();
  const baseId = useId();
  const [advancedOpen, setAdvancedOpen] = useState(defaultAdvancedOpen);
  const nowMs = now();

  const anyGrantOn = LINK_POLICY_GRANT_KEYS.some((key) =>
    isLinkPolicyGrantActive(linkPolicyGrant(value.writeGrants, key), nowMs),
  );
  const titleIssue = titleTemplateIssue(value.threadTitleTemplate);
  const notesOver = ownerNotesOverLimit(value.ownerNotes);
  const formatDate = (iso: string) =>
    new Date(iso).toLocaleDateString(formatLocale, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });

  const updateDocPath = (index: number, path: string) =>
    onChange({
      ...value,
      docPaths: value.docPaths.map((current, i) => (i === index ? path : current)),
    });

  return (
    <div data-slot="hosted-bots-link-policy" className="flex flex-col gap-3">
      <fieldset className="flex flex-col gap-1.5" disabled={disabled}>
        <legend className="mb-1 font-medium text-ui">{t("bots:hostedLinkPolicyGrants")}</legend>
        {LINK_POLICY_GRANT_KEYS.map((key) => {
          const grant = linkPolicyGrant(value.writeGrants, key);
          const active = isLinkPolicyGrantActive(grant, nowMs);
          const label = t(GRANT_LABEL_KEYS[key]);
          return (
            <div key={key} data-grant={key} className="flex min-h-8 items-center gap-3">
              <Switch
                checked={active}
                disabled={disabled}
                aria-label={label}
                onCheckedChange={(checked) =>
                  onChange({
                    ...value,
                    writeGrants: setLinkPolicyGrant(
                      value.writeGrants,
                      key,
                      checked
                        ? { state: "on", days: LINK_POLICY_DEFAULT_GRANT_DAYS }
                        : { state: "off" },
                      now(),
                    ),
                  })
                }
              />
              <span className="min-w-0 flex-1 truncate text-ui">{label}</span>
              {active ? (
                <Select
                  value={null}
                  disabled={disabled}
                  onValueChange={(days) => {
                    if (!isGrantDays(days)) return;
                    onChange({
                      ...value,
                      writeGrants: setLinkPolicyGrant(
                        value.writeGrants,
                        key,
                        { state: "on", days },
                        now(),
                      ),
                    });
                  }}
                >
                  <SelectTrigger
                    size="xs"
                    className="w-auto min-w-0"
                    aria-label={t("bots:hostedLinkPolicyGrantValidityFor", { value0: label })}
                  >
                    <SelectValue>
                      {grant.expiresAt === null
                        ? t("bots:hostedLinkPolicyGrantNoExpiry")
                        : t("bots:hostedLinkPolicyGrantExpires", {
                            value0: formatDate(grant.expiresAt),
                          })}
                    </SelectValue>
                  </SelectTrigger>
                  <ComposerPickerSelectPopup align="end">
                    {LINK_POLICY_GRANT_DAYS.map((days) => (
                      <SelectItem key={days} value={days}>
                        {t("bots:hostedLinkPolicyGrantDays", { count: days })}
                      </SelectItem>
                    ))}
                  </ComposerPickerSelectPopup>
                </Select>
              ) : (
                <span className="text-ui-sm text-muted-foreground">
                  {t("bots:hostedLinkPolicyGrantOff")}
                </span>
              )}
            </div>
          );
        })}
        {anyGrantOn ? (
          <p className="flex items-center gap-1.5 text-ui-xs text-muted-foreground">
            <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
            {t("bots:hostedLinkPolicyGrantApprovalHint")}
          </p>
        ) : null}
      </fieldset>

      <div className="flex flex-col">
        <button
          type="button"
          className="flex items-center gap-1.5 self-start rounded-md py-1 font-medium text-ui hover:text-foreground/80"
          aria-expanded={advancedOpen}
          aria-controls={`${baseId}-advanced`}
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          <DisclosureChevron open={advancedOpen} />
          {t("bots:hostedLinkPolicyAdvanced")}
        </button>
        <DisclosureRegion open={advancedOpen}>
          <fieldset
            id={`${baseId}-advanced`}
            className="flex flex-col gap-4 pt-2"
            disabled={disabled}
          >
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${baseId}-title`} className="font-medium text-ui">
                {t("bots:hostedLinkPolicyTitleTemplate")}
              </label>
              <Input
                id={`${baseId}-title`}
                size="sm"
                value={value.threadTitleTemplate}
                aria-invalid={titleIssue !== null || undefined}
                aria-describedby={`${baseId}-title-hint`}
                onChange={(event) =>
                  onChange({ ...value, threadTitleTemplate: event.currentTarget.value })
                }
              />
              <p
                id={`${baseId}-title-hint`}
                className={cn(
                  "text-ui-xs",
                  titleIssue ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {titleIssue
                  ? t(TITLE_ISSUE_KEYS[titleIssue])
                  : t("bots:hostedLinkPolicyTitleTemplateHint")}
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <span id={`${baseId}-docs`} className="font-medium text-ui">
                {t("bots:hostedLinkPolicyDocPaths")}
              </span>
              <p className="text-ui-xs text-muted-foreground">
                {t("bots:hostedLinkPolicyDocPathsHint")}
              </p>
              <ul aria-labelledby={`${baseId}-docs`} className="flex flex-col gap-1.5">
                {value.docPaths.map((path, index) => {
                  const issue = path.trim().length === 0 ? null : docPathIssue(path);
                  const hintId = `${baseId}-doc-${index}-hint`;
                  return (
                    // Paths may repeat while typing; the index is the row identity here.
                    // oxlint-disable-next-line react/no-array-index-key
                    <li key={index} className="flex flex-col gap-1">
                      <div className="flex items-center gap-1.5">
                        <Input
                          size="sm"
                          value={path}
                          placeholder="AGENTS.md"
                          aria-label={t("bots:hostedLinkPolicyDocPathLabel", {
                            value0: index + 1,
                          })}
                          aria-invalid={issue !== null || undefined}
                          {...(issue ? { "aria-describedby": hintId } : {})}
                          onChange={(event) => updateDocPath(index, event.currentTarget.value)}
                        />
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={t("bots:hostedLinkPolicyDocPathRemove", {
                            value0: path.trim() || index + 1,
                          })}
                          onClick={() =>
                            onChange({
                              ...value,
                              docPaths: value.docPaths.filter((_, i) => i !== index),
                            })
                          }
                        >
                          <XIcon aria-hidden="true" />
                        </Button>
                      </div>
                      {issue ? (
                        <p id={hintId} className="text-ui-xs text-destructive">
                          {t(DOC_PATH_ISSUE_KEYS[issue])}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              <Button
                size="xs"
                variant="outline"
                className="self-start"
                disabled={disabled || value.docPaths.length >= LINK_POLICY_DOC_PATHS_MAX}
                onClick={() => onChange({ ...value, docPaths: [...value.docPaths, ""] })}
              >
                {t("bots:hostedLinkPolicyDocPathAdd")}
              </Button>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${baseId}-notes`} className="font-medium text-ui">
                {t("bots:hostedLinkPolicyOwnerNotes")}
              </label>
              <Textarea
                id={`${baseId}-notes`}
                value={value.ownerNotes}
                rows={4}
                aria-invalid={notesOver || undefined}
                aria-describedby={`${baseId}-notes-count`}
                onChange={(event) => onChange({ ...value, ownerNotes: event.currentTarget.value })}
              />
              <div className="flex items-start justify-between gap-3 text-ui-xs">
                <p className="text-muted-foreground">{t("bots:hostedLinkPolicyOwnerNotesHint")}</p>
                <p
                  id={`${baseId}-notes-count`}
                  data-slot="owner-notes-count"
                  className={cn(
                    "shrink-0 tabular-nums",
                    notesOver ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {t("bots:hostedLinkPolicyOwnerNotesCount", {
                    value0: value.ownerNotes.length,
                    value1: LINK_POLICY_OWNER_NOTES_MAX,
                  })}
                </p>
              </div>
            </div>
          </fieldset>
        </DisclosureRegion>
      </div>
    </div>
  );
}
