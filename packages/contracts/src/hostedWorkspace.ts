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

// ---------------------------------------------------------------------------
// Native Bots screen read model (BOT-50). Contracts only; the server projection
// (BOT-51) normalizes agentes.chat data into these shapes. Every text field is
// untrusted remote content and must never authorize tools or approvals.
// ---------------------------------------------------------------------------

export const HOSTED_BOTS_MAX_ITEMS = 50;
export const HOSTED_BOTS_MAX_TEXT_LENGTH = 512;
export const HOSTED_BOTS_MAX_MESSAGE_LENGTH = 16_000;
export const HOSTED_BOTS_MAX_WIKI_PAGE_LENGTH = 64_000;

const strict = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct(fields).annotate({ parseOptions: { onExcessProperty: "error" } });

const BotsText = Schema.String.check(Schema.isMaxLength(HOSTED_BOTS_MAX_TEXT_LENGTH));
const BotsTimestamp = Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)));
/** Only absolute http(s) links; the projection further restricts them to the workspace origin. */
const BotsLink = Schema.NullOr(
  Schema.String.check(Schema.isMaxLength(4096), Schema.isPattern(/^https?:\/\/[^\s]+$/iu)),
);
const Untrusted = Schema.Literal(true);
const boundedList = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).check(Schema.isMaxLength(HOSTED_BOTS_MAX_ITEMS));

export const HostedBotsTaskStatus = Schema.Literals([
  "waiting_approval",
  "waiting_input",
  "done",
  "failed",
  "canceled",
  "still_running",
  "no_run",
  "unknown",
]);
export type HostedBotsTaskStatus = typeof HostedBotsTaskStatus.Type;

export const HostedBotsAgent = strict({
  id: Id,
  name: BotsText,
  handle: BotsText,
  role: BotsText,
  canMessage: Schema.Boolean,
});
export type HostedBotsAgent = typeof HostedBotsAgent.Type;

export const HostedBotsChannel = strict({
  id: Id,
  name: BotsText,
  member: Schema.Boolean,
  url: BotsLink,
});
export type HostedBotsChannel = typeof HostedBotsChannel.Type;

export const HostedBotsTask = strict({
  id: Id,
  agentId: Schema.NullOr(Id),
  agentName: BotsText,
  title: BotsText,
  status: HostedBotsTaskStatus,
  url: BotsLink,
  createdAt: BotsTimestamp,
  updatedAt: BotsTimestamp,
});
export type HostedBotsTask = typeof HostedBotsTask.Type;

/** Overview and board: agents, channels and tasks of one hosted workspace. */
export const HostedBotsOverview = strict({
  untrusted: Untrusted,
  agents: boundedList(HostedBotsAgent),
  channels: boundedList(HostedBotsChannel),
  tasks: boundedList(HostedBotsTask),
});
export type HostedBotsOverview = typeof HostedBotsOverview.Type;

export const HostedBotsMessage = strict({
  id: Id,
  authorName: BotsText,
  authorKind: Schema.Literals(["human", "agent", "system", "unknown"]),
  text: Schema.String.check(Schema.isMaxLength(HOSTED_BOTS_MAX_MESSAGE_LENGTH)),
  createdAt: BotsTimestamp,
  untrusted: Untrusted,
});
export type HostedBotsMessage = typeof HostedBotsMessage.Type;

/** One page of a conversation, newest page first; `nextBefore` fetches older messages. */
export const HostedBotsConversationPage = strict({
  untrusted: Untrusted,
  conversationId: Id,
  messages: boundedList(HostedBotsMessage),
  nextBefore: Schema.NullOr(Id),
});
export type HostedBotsConversationPage = typeof HostedBotsConversationPage.Type;

export const HostedBotsWikiEntry = strict({
  id: Id,
  title: BotsText,
  updatedAt: BotsTimestamp,
  url: BotsLink,
});
export type HostedBotsWikiEntry = typeof HostedBotsWikiEntry.Type;

export const HostedBotsWikiList = strict({
  untrusted: Untrusted,
  pages: boundedList(HostedBotsWikiEntry),
});
export type HostedBotsWikiList = typeof HostedBotsWikiList.Type;

export const HostedBotsWikiPage = strict({
  untrusted: Untrusted,
  id: Id,
  title: BotsText,
  body: Schema.String.check(Schema.isMaxLength(HOSTED_BOTS_MAX_WIKI_PAGE_LENGTH)),
  updatedAt: BotsTimestamp,
  url: BotsLink,
});
export type HostedBotsWikiPage = typeof HostedBotsWikiPage.Type;

/**
 * One Synara thread an external MCP integration created (`synara_create_task`) or
 * continued (`synara_send_message`), aggregated from the gateway's own records and
 * limited to the integration's project grant (BOT-63). Ids only: the client renders
 * the row from its own thread state, so no thread text crosses this boundary.
 */
export const HostedBotsSynaraThread = strict({
  threadId: Id,
  integrationId: Id,
  integrationName: BotsText,
  origin: Schema.Literals(["created", "continued"]),
  lastActivityAt: Schema.String.check(Schema.isMaxLength(64)),
});
export type HostedBotsSynaraThread = typeof HostedBotsSynaraThread.Type;

export const HostedBotsSynaraThreads = strict({
  threads: boundedList(HostedBotsSynaraThread),
});
export type HostedBotsSynaraThreads = typeof HostedBotsSynaraThreads.Type;

export const HostedBotsOverviewReadInput = strict({
  view: Schema.Literal("overview"),
  connectorId: Id,
});
export const HostedBotsConversationReadInput = strict({
  view: Schema.Literal("conversation"),
  connectorId: Id,
  conversationId: Id,
  before: Schema.optional(Id),
});
export const HostedBotsWikiListReadInput = strict({
  view: Schema.Literal("wikiList"),
  connectorId: Id,
});
export const HostedBotsWikiPageReadInput = strict({
  view: Schema.Literal("wikiPage"),
  connectorId: Id,
  pageId: Id,
});

/** Synara threads created or continued by external integrations; served by Synara itself. */
export const HostedBotsSynaraThreadsReadInput = strict({
  view: Schema.Literal("synaraThreads"),
  connectorId: Id,
});

/** Views read from the hosted workspace connector (cached per principal). */
export const HostedBotsConnectorReadInput = Schema.Union([
  HostedBotsOverviewReadInput,
  HostedBotsConversationReadInput,
  HostedBotsWikiListReadInput,
  HostedBotsWikiPageReadInput,
]);
export type HostedBotsConnectorReadInput = typeof HostedBotsConnectorReadInput.Type;

export const HostedBotsReadInput = Schema.Union([
  HostedBotsOverviewReadInput,
  HostedBotsConversationReadInput,
  HostedBotsWikiListReadInput,
  HostedBotsWikiPageReadInput,
  HostedBotsSynaraThreadsReadInput,
]);
export type HostedBotsReadInput = typeof HostedBotsReadInput.Type;

/** Result of `server.readHostedBots`, matching the requested `view`. */
export const HostedBotsReadResult = Schema.Union([
  strict({ view: Schema.Literal("overview"), data: HostedBotsOverview }),
  strict({ view: Schema.Literal("conversation"), data: HostedBotsConversationPage }),
  strict({ view: Schema.Literal("wikiList"), data: HostedBotsWikiList }),
  strict({ view: Schema.Literal("wikiPage"), data: HostedBotsWikiPage }),
  strict({ view: Schema.Literal("synaraThreads"), data: HostedBotsSynaraThreads }),
]);
export type HostedBotsReadResult = typeof HostedBotsReadResult.Type;
