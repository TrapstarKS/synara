// FILE: EditProjectDialog.tsx
// Purpose: Edit a project's local name, its look (emoji, or icon and color), the extra
//          source folders of an ordinary project, and the opening conversation Claude
//          starts every new thread with.
// Layer: UI component
// Exports: EditProjectDialog, EditProjectValue

import { useEffect, useId, useRef, useState } from "react";

import {
  PROJECT_SEED_CONVERSATION_PATH,
  ProjectSeedConversation,
  type ProjectSeedMessage,
} from "@synara/contracts";
import { Schema } from "effect";

import { isElectron } from "~/env";
import { useAdditionalProjectFolders } from "~/hooks/useAdditionalProjectFolders";
import { CentralIcon } from "~/lib/central-icons";
import type { ProjectAppearance } from "~/lib/projectAppearance";
import { readNativeApi } from "~/nativeApi";
import { ComposerPickerSelectPopup } from "./chat/ComposerPickerMenuPopup";
import { PROJECT_DIALOG_FIELD_CONTROL_CLASS_NAME } from "./CreateGitHubProjectFields";
import { ProjectAppearancePicker } from "./ProjectAppearancePicker";
import { ProjectFolderAddRow, ProjectFolderList } from "./ProjectFolderList";
import { ProjectSidebarIcon } from "./ProjectSidebarIcon";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  dialogFieldLabelClassName,
} from "./ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { Select, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Textarea } from "./ui/textarea";
import { toastManager } from "./ui/toast";
import { useTranslation } from "~/i18n";

export interface EditProjectValue {
  /** Empty clears the local name, so the project shows its folder name again. */
  readonly name: string;
  readonly appearance: ProjectAppearance | null;
  /** Extra source folders after the primary one; present only when the dialog edits them. */
  readonly additionalFolders?: ReadonlyArray<string>;
}

export interface EditProjectDialogProps {
  open: boolean;
  cwd: string;
  /** Placeholder for the name field: what the project is called with no local name. */
  folderName: string;
  initialValue: EditProjectValue;
  /**
   * Shows the source folders (primary first, then `initialValue.additionalFolders`) so
   * folders can be added or removed. Only ordinary projects span several folders.
   */
  editFolders?: boolean;
  onOpenChange: (open: boolean) => void;
  /** A rejected save keeps the dialog open and shows the error. */
  onSave: (value: EditProjectValue) => void | Promise<void>;
}

export function EditProjectDialog({
  open,
  cwd,
  folderName,
  initialValue,
  editFolders = false,
  onOpenChange,
  onSave,
}: EditProjectDialogProps) {
  const { t } = useTranslation();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("workspace:editProject")}</DialogTitle>
        </DialogHeader>
        {/* Field state lives below DialogPopup, which unmounts its children after the close
            transition, so each open seeds a fresh draft from initialValue. */}
        <EditProjectForm
          cwd={cwd}
          folderName={folderName}
          initialValue={initialValue}
          editFolders={editFolders}
          onOpenChange={onOpenChange}
          onSave={onSave}
        />
      </DialogPopup>
    </Dialog>
  );
}

function EditProjectForm({
  cwd,
  folderName,
  initialValue,
  editFolders,
  onOpenChange,
  onSave,
}: Omit<EditProjectDialogProps, "open">) {
  const { t } = useTranslation();

  const [name, setName] = useState(initialValue.name);
  const [appearance, setAppearance] = useState(initialValue.appearance);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [isPickingFolder, setIsPickingFolder] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // The primary folder stays fixed here (Change project path moves it); extra ones come and go.
  const { additionalFolders, addFolder, removeFolder } = useAdditionalProjectFolders({
    primary: cwd,
    initial: initialValue.additionalFolders ?? [],
    onProblem: setFormError,
  });
  const nameInputId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Deferred a frame: the dialog moves focus itself on open. Matches RenameDialog.
    const frame = window.requestAnimationFrame(() => {
      const nameInput = document.getElementById(nameInputId);
      if (nameInput instanceof HTMLInputElement) {
        nameInput.focus();
        nameInput.select();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [nameInputId]);

  // null while the project's seed file loads; a missing or unreadable file starts empty.
  const [seedMessages, setSeedMessages] = useState<ProjectSeedMessage[] | null>(null);
  const [seedDirty, setSeedDirty] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const api = readNativeApi();
    const load = api
      ? api.projects
          .readFile({ cwd, relativePath: PROJECT_SEED_CONVERSATION_PATH })
          .then((result) => [...decodeSeedConversation(result.contents).messages])
      : Promise.resolve([]);
    void load
      .catch(() => [])
      .then((messages) => {
        if (!cancelled) setSeedMessages(messages);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  const updateSeedMessages = (next: ProjectSeedMessage[]) => {
    setSeedMessages(next);
    setSeedDirty(true);
  };

  const browseFolder = async () => {
    const api = readNativeApi();
    if (!api || isPickingFolder || saving) return;
    setIsPickingFolder(true);
    // No try/finally: the React Compiler skips optimizing components that use it.
    try {
      const picked = await api.dialogs.pickFolder();
      if (picked) addFolder(picked);
    } catch (error) {
      setFormError(
        error instanceof Error
          ? error.message
          : t("workspace:projectPicker_unableToOpenFolderPicker"),
      );
    }
    setIsPickingFolder(false);
  };

  const save = async () => {
    if (saving) return;
    // Built outside the try: a conditional spread inside it makes the React Compiler bail out.
    const value: EditProjectValue = {
      name: name.trim(),
      appearance,
      ...(editFolders ? { additionalFolders } : {}),
    };
    setSaving(true);
    setFormError(null);
    try {
      await onSave(value);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t("workspace:anUnknownErrorOccurred"));
      setSaving(false);
      return;
    }
    // Only an edited conversation is written, so a failed load never overwrites the file.
    const api = readNativeApi();
    if (seedDirty && seedMessages && api) {
      const messages = seedMessages.filter((message) => message.text.trim() !== "");
      void api.projects
        .writeFile({
          cwd,
          relativePath: PROJECT_SEED_CONVERSATION_PATH,
          contents: `${JSON.stringify({ messages }, null, 2)}\n`,
        })
        .catch(() =>
          toastManager.add({ type: "error", title: t("workspace:seedConversation_saveFailed") }),
        );
    }
    setSaving(false);
    onOpenChange(false);
  };

  return (
    <>
      <DialogPanel>
        {/* The popup is a sibling of the form, not a child of the field: React bubbles
            portal events through the component tree, so inside InputGroupAddon every click
            on the picker's empty space reached the addon's handler and pulled focus into
            the name input. */}
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            {/* Same field as Add project's folder path: the glyph sits in a leading cell,
                here as the button that opens the picker. */}
            <InputGroup className={PROJECT_DIALOG_FIELD_CONTROL_CLASS_NAME}>
              {/* Rounded and clipped like the field: the button's hover / open fill would otherwise
                square off past the field's corners. */}
              <InputGroupAddon className="w-10 self-stretch overflow-hidden rounded-s-[inherit] border-e border-border ps-0 has-[>button]:ms-0">
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      aria-label={t("workspace:scripts_chooseIcon")}
                      className="flex size-full cursor-pointer items-center justify-center rounded-s-[inherit] text-muted-foreground outline-hidden transition-colors hover:bg-foreground/5 focus-visible:bg-foreground/6 data-popup-open:bg-foreground/6"
                    />
                  }
                >
                  <span className="relative flex size-4 items-center justify-center">
                    <ProjectSidebarIcon cwd={cwd} expanded={false} appearance={appearance} />
                  </span>
                </PopoverTrigger>
              </InputGroupAddon>
              <InputGroupInput
                id={nameInputId}
                aria-label={t("workspace:projectName")}
                value={name}
                placeholder={folderName}
                onChange={(event) => setName(event.target.value)}
              />
            </InputGroup>
          </form>
          <PopoverPopup
            align="start"
            side="bottom"
            sideOffset={8}
            initialFocus={searchInputRef}
            // Opaque like the dialog it opens over: the frosted default lets the
            // dialog's own buttons show through the grid.
            className="w-[22.5rem] bg-popover"
          >
            <ProjectAppearancePicker
              value={appearance}
              searchInputRef={searchInputRef}
              onChange={setAppearance}
              onEmojiPicked={() => setPickerOpen(false)}
            />
          </PopoverPopup>
        </Popover>
        {editFolders ? (
          <ProjectFolderList
            className="mt-4"
            folders={[cwd, ...additionalFolders]}
            disabled={saving || isPickingFolder}
            primaryLocked
            onRemove={removeFolder}
            addRow={
              <ProjectFolderAddRow
                browse={isElectron ? undefined : readNativeApi()?.filesystem.browse}
                picker={isElectron}
                disabled={saving || isPickingFolder}
                picking={isPickingFolder}
                onBrowse={() => void browseFolder()}
                onAdd={addFolder}
                onInputChange={() => setFormError(null)}
              />
            }
          />
        ) : null}
        <SeedConversationEditor messages={seedMessages} onChange={updateSeedMessages} />
        {formError ? (
          <p role="alert" className="mt-3 text-ui-xs text-destructive">
            {formError}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" size="sm" disabled={saving} onClick={() => onOpenChange(false)}>
          {t("common:form_cancel")}
        </Button>
        <Button size="sm" disabled={saving} onClick={() => void save()}>
          {t("computer:form_save")}
        </Button>
      </DialogFooter>
    </>
  );
}

const decodeSeedConversation = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProjectSeedConversation),
);

function SeedConversationEditor({
  messages,
  onChange,
}: {
  messages: ProjectSeedMessage[] | null;
  onChange: (messages: ProjectSeedMessage[]) => void;
}) {
  const { t } = useTranslation();
  const labelId = useId();
  const roleLabel = (role: ProjectSeedMessage["role"]) =>
    role === "user" ? t("workspace:seedConversation_user") : t("workspace:seedConversation_agent");
  const updateAt = (index: number, patch: Partial<ProjectSeedMessage>) =>
    onChange(messages!.map((message, i) => (i === index ? { ...message, ...patch } : message)));

  return (
    <div className="mt-4 space-y-2" role="group" aria-labelledby={labelId}>
      <div>
        <span id={labelId} className={`block ${dialogFieldLabelClassName} text-ui text-foreground`}>
          {t("workspace:seedConversation")}
        </span>
        <p className="text-muted-foreground text-ui-xs">
          {t("workspace:seedConversation_hint", { path: PROJECT_SEED_CONVERSATION_PATH })}
        </p>
      </div>
      {messages === null ? null : (
        <>
          <div className="max-h-80 space-y-2 overflow-y-auto">
            {messages.map((message, index) => (
              // Rows have no stable id; index keys are fine for an append/remove-only list
              // whose rows own no uncontrolled state.
              <div key={index} className="flex items-start gap-2">
                <Select
                  value={message.role}
                  onValueChange={(next) => {
                    if (next === "user" || next === "assistant") updateAt(index, { role: next });
                  }}
                >
                  <SelectTrigger
                    aria-label={t("workspace:seedConversation_role")}
                    className="w-28 shrink-0"
                  >
                    <SelectValue>{roleLabel(message.role)}</SelectValue>
                  </SelectTrigger>
                  <ComposerPickerSelectPopup align="start">
                    <SelectItem value="user">{roleLabel("user")}</SelectItem>
                    <SelectItem value="assistant">{roleLabel("assistant")}</SelectItem>
                  </ComposerPickerSelectPopup>
                </Select>
                <Textarea
                  size="sm"
                  aria-label={t("workspace:seedConversation_message")}
                  value={message.text}
                  onChange={(event) => updateAt(index, { text: event.target.value })}
                />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("workspace:seedConversation_remove")}
                  onClick={() => onChange(messages.filter((_, i) => i !== index))}
                >
                  <CentralIcon name="trash-can" className="size-4" aria-hidden="true" />
                </Button>
              </div>
            ))}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              onChange([
                ...messages,
                { role: messages.at(-1)?.role === "user" ? "assistant" : "user", text: "" },
              ])
            }
          >
            <CentralIcon name="plus-medium" className="size-4" aria-hidden="true" />
            {t("workspace:seedConversation_add")}
          </Button>
        </>
      )}
    </div>
  );
}
