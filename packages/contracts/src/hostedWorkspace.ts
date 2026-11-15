import { Schema } from "effect";

const Text = Schema.String.check(Schema.isMaxLength(512));
const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const Link = Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096)));

export const HostedWorkspaceReadInput = Schema.Struct({ connectorId: Id });
export type HostedWorkspaceReadInput = typeof HostedWorkspaceReadInput.Type;

export const HostedWorkspaceOverview = Schema.Struct({
  agents: Schema.Array(
    Schema.Struct({ id: Id, name: Text, handle: Text, role: Text, canMessage: Schema.Boolean }),
  ).check(Schema.isMaxLength(50)),
  channels: Schema.Array(
    Schema.Struct({ id: Id, name: Text, member: Schema.Boolean, url: Link }),
  ).check(Schema.isMaxLength(50)),
  tasks: Schema.Array(
    Schema.Struct({ id: Id, agentName: Text, status: Text, url: Link, createdAt: Text }),
  ).check(Schema.isMaxLength(50)),
});
export type HostedWorkspaceOverview = typeof HostedWorkspaceOverview.Type;
