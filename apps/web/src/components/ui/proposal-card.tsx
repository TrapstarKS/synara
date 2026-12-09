import type { ReactNode } from "react";

/** The elevated surface shared by connector cards and every proposal card. */
export const PROPOSAL_CARD_SURFACE_CLASS_NAME =
  "min-w-0 rounded-xl border border-border bg-[var(--color-background-elevated-primary)] p-4 text-ui";

/**
 * The common frame of an inert proposal in the transcript: identity, an
 * optional summary while pending, details, then the accept/dismiss controls
 * or the settled outcome, and the last resolution error.
 */
export function ProposalCardFrame(props: {
  ariaLabel: string;
  header: ReactNode;
  pending: boolean;
  summary?: ReactNode;
  children?: ReactNode;
  actions: ReactNode;
  outcome: ReactNode;
  error?: string | null;
}) {
  return (
    <section
      className={`${PROPOSAL_CARD_SURFACE_CLASS_NAME} w-full max-w-xl`}
      aria-label={props.ariaLabel}
    >
      {props.header}
      {props.pending && props.summary ? (
        <p className="mt-4 text-ui-sm text-muted-foreground">{props.summary}</p>
      ) : null}
      {props.children}
      {props.pending ? (
        <div className="mt-4 flex justify-end">{props.actions}</div>
      ) : (
        <p className="mt-4 text-ui-sm text-muted-foreground">{props.outcome}</p>
      )}
      {props.error ? (
        <p role="alert" className="mt-3 text-ui-sm text-destructive">
          {props.error}
        </p>
      ) : null}
    </section>
  );
}
