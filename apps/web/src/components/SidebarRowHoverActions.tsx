// FILE: SidebarRowHoverActions.tsx
// Purpose: Absolutely positioned hover action strip on thread/chat rows.
// Layer: Sidebar UI primitive
// Exports: SidebarRowHoverActions

import type { ReactNode } from "react";
import { RowHoverActions } from "./RowHoverActions";

export function SidebarRowHoverActions({
  threadId,
  children,
}: {
  threadId: string;
  children: ReactNode;
}) {
  return (
    <RowHoverActions
      group="thread-row"
      data-testid={`thread-hover-actions-${threadId}`}
      // Touch layouts have no hover: keep the actions visible and in the row's flow.
      className="max-md:pointer-events-auto max-md:static max-md:my-0 max-md:opacity-100"
    >
      {children}
    </RowHoverActions>
  );
}
