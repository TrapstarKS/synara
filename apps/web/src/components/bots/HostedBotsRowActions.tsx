// FILE: HostedBotsRowActions.tsx
// Purpose: The trailing actions of a Bots row (board task, agent). One action shows as a plain
//          button; two or more go into a "…" menu, where variants of one action (copy link /
//          copy ID) open as a submenu.
// Layer: Bots UI component
// Exports: HostedBotsRowActions, countRowActions
// Why: No React renderer for ContextMenuItem trees existed; this one keeps the same shape that
//      contextMenuGroup produces so callers build their rows with that helper.

import type { ContextMenuItem } from "@synara/contracts";

import { Button } from "~/components/ui/button";
import { IconButton } from "~/components/ui/icon-button";
import {
  Menu,
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { MoreHorizontalIcon } from "~/lib/icons";
import {
  ComposerPickerMenuPopup,
  ComposerPickerMenuSubPopup,
} from "../chat/ComposerPickerMenuPopup";

/** Leaf actions in a row's item tree; group rows count as their children. */
export function countRowActions(items: readonly ContextMenuItem[]): number {
  return items.reduce(
    (total, item) => total + (item.children?.length ? countRowActions(item.children) : 1),
    0,
  );
}

function firstLeaf<T extends string>(
  items: readonly ContextMenuItem<T>[],
): ContextMenuItem<T> | null {
  for (const item of items) {
    if (item.children?.length) {
      const leaf = firstLeaf(item.children);
      if (leaf) return leaf;
    } else {
      return item;
    }
  }
  return null;
}

export function HostedBotsRowActions<T extends string>({
  items,
  menuLabel,
  singleActionLabel,
  onSelect,
}: {
  items: readonly ContextMenuItem<T>[];
  /** Accessible name of the "…" trigger, e.g. "Actions for <row>". */
  menuLabel: string;
  /** Accessible name for the lone button; defaults to its visible label. */
  singleActionLabel?: (item: ContextMenuItem<T>) => string;
  onSelect: (id: T) => void;
}) {
  const count = countRowActions(items);
  if (count === 0) return null;

  if (count === 1) {
    const only = firstLeaf(items)!;
    return (
      <Button
        size="xs"
        variant="ghost"
        className="shrink-0"
        aria-label={singleActionLabel?.(only) ?? only.label}
        onClick={() => onSelect(only.id)}
      >
        {only.label}
      </Button>
    );
  }

  return (
    <Menu modal={false}>
      <MenuTrigger
        render={
          <IconButton variant="ghost" size="icon-xs" className="shrink-0" label={menuLabel}>
            <MoreHorizontalIcon className="size-3.5" />
          </IconButton>
        }
      />
      <ComposerPickerMenuPopup align="end" side="bottom">
        <RowActionItems items={items} onSelect={onSelect} />
      </ComposerPickerMenuPopup>
    </Menu>
  );
}

function RowActionItems<T extends string>({
  items,
  onSelect,
}: {
  items: readonly ContextMenuItem<T>[];
  onSelect: (id: T) => void;
}) {
  return items.map((item) => <RowActionItem key={item.id} item={item} onSelect={onSelect} />);
}

function RowActionItem<T extends string>({
  item,
  onSelect,
}: {
  item: ContextMenuItem<T>;
  onSelect: (id: T) => void;
}) {
  const separator = item.separatorBefore ? <MenuSeparator /> : null;
  if (item.children?.length) {
    return (
      <>
        {separator}
        <MenuSub>
          <MenuSubTrigger>{item.label}</MenuSubTrigger>
          <ComposerPickerMenuSubPopup>
            <RowActionItems items={item.children} onSelect={onSelect} />
          </ComposerPickerMenuSubPopup>
        </MenuSub>
      </>
    );
  }
  return (
    <>
      {separator}
      <MenuItem
        variant={item.destructive ? "destructive" : "default"}
        onClick={() => onSelect(item.id)}
      >
        {item.label}
      </MenuItem>
    </>
  );
}
