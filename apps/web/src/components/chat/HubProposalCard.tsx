import {
  WS_METHODS,
  type HubProposal,
  type ProjectAgentListProposalsResult,
} from "@synara/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ProposalActions } from "~/components/ui/proposal-actions";
import { ProposalCardFrame } from "~/components/ui/proposal-card";
import { useTranslation } from "~/i18n";
import { useEnvironmentApi } from "~/lib/peers/EnvironmentApiProvider";
import type { EnvironmentApi } from "~/lib/peers/environmentApi";
import { ensureNativeApi } from "~/nativeApi";

export const HUB_PROPOSALS_QUERY_KEY = ["projectAgent", "hubProposals"] as const;
// A proposal lives on the computer whose agent made it: a card in a paired computer's thread
// reads and resolves it there, never against this window's own server.
export function hubProposalsQueryOptions(api?: EnvironmentApi) {
  const peerEnvironmentId = api?.kind === "peer" ? api.environmentId : null;
  return {
    queryKey: peerEnvironmentId
      ? ([...HUB_PROPOSALS_QUERY_KEY, peerEnvironmentId] as const)
      : HUB_PROPOSALS_QUERY_KEY,
    queryFn: () =>
      api?.kind === "peer"
        ? api.request<ProjectAgentListProposalsResult>(WS_METHODS.projectAgentListProposals, {})
        : ensureNativeApi().projectAgent.listProposals({}),
    refetchInterval: 5_000,
    retry: false,
  } as const;
}

/**
 * An agent's hub change waiting for the owner, shown in the calling thread.
 * The diff is the server's `describeProposedChange` text, never truncated;
 * only the owner RPC `projectAgent.resolveProposal` applies it.
 */
export function HubProposalCard({ proposalId }: { proposalId: string }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const api = useEnvironmentApi();
  const query = useQuery(hubProposalsQueryOptions(api));
  const mutation = useMutation({
    mutationFn: (resolution: "accepted" | "dismissed") =>
      api.kind === "peer"
        ? api.request<HubProposal>(WS_METHODS.projectAgentResolveProposal, {
            proposalId,
            resolution,
          })
        : ensureNativeApi().projectAgent.resolveProposal({ proposalId, resolution }),
    onSuccess: () => client.invalidateQueries({ queryKey: HUB_PROPOSALS_QUERY_KEY }),
  });
  const listed = query.data?.proposals.find((entry) => entry.proposalId === proposalId);
  const resolved: HubProposal | undefined = mutation.data;
  const proposal = resolved ?? listed;
  if (!proposal)
    return (
      <p className="text-ui-sm text-muted-foreground">
        {query.isError
          ? t("workspace:hubProposalUnavailable")
          : query.isPending
            ? t("workspace:hubProposalLoading")
            : t("workspace:hubProposalNotPending")}
      </p>
    );
  const pending = proposal.state === "pending";
  const description = query.data?.descriptions?.[proposalId];
  return (
    <ProposalCardFrame
      ariaLabel={t("workspace:hubProposal")}
      header={
        <span className="text-ui-lg font-semibold">
          {proposal.kind === "create"
            ? t("workspace:hubProposalCreate")
            : proposal.kind === "move"
              ? t("workspace:hubProposalMove")
              : t("workspace:hubProposalUpdate")}
        </span>
      }
      pending={pending}
      summary={t("workspace:hubProposalSummary")}
      actions={
        <ProposalActions
          pending={mutation.isPending}
          onResolve={(resolution) => mutation.mutate(resolution)}
        />
      }
      outcome={
        proposal.state === "applied"
          ? t("workspace:hubProposalApplied")
          : proposal.state === "dismissed"
            ? t("workspace:hubProposalDismissed")
            : proposal.state === "expired"
              ? t("workspace:hubProposalExpired")
              : t("workspace:hubProposalFailed", {
                  value0: proposal.failure ?? t("workspace:hubProposalUnknownError"),
                })
      }
      error={
        mutation.isError
          ? mutation.error instanceof Error
            ? mutation.error.message
            : t("workspace:hubProposalResolveFailed")
          : null
      }
    >
      {pending && description ? (
        <pre className="mt-4 max-h-96 overflow-auto rounded-lg bg-muted/40 p-3 font-mono text-ui-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
          {description}
        </pre>
      ) : null}
    </ProposalCardFrame>
  );
}
