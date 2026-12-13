import { Effect, Layer, Stream } from "effect";

import { AgentGatewayCredentialsWithSecretsLive } from "../agentGateway/Layers/AgentGatewayCredentials";
import { TrapFastWorkerSlotsLive } from "../agentGateway/Layers/TrapFastWorkerSlots";
import { ServerSecretStoreLive } from "../auth/Layers/ServerSecretStore";
import { resolveCodexImportHome } from "../codexHomePaths";
import { ServerConfig } from "../config";
import { makeMateCoordinatorLookup } from "../persistence/Layers/MateRepository";
import {
  makeProviderServerPasswordResolver,
  ProviderCredentials,
  ProviderCredentialsLive,
} from "../providerCredentials";
import { ServerSettingsService } from "../serverSettings";
import { SecretValueRegistryLive } from "../secrets/secretValueRegistry";
import { makeChatGptAdapterLive } from "./Layers/ChatGptAdapter";
import { makeClaudeAdapterLive } from "./Layers/ClaudeAdapter";
import { makeCodexAdapterLive } from "./Layers/CodexAdapter";
import { makeCursorAdapterLive } from "./Layers/CursorAdapter";
import { makeDevinAdapterLive } from "./Layers/DevinAdapter";
import { makeEventNdjsonLogger } from "./Layers/EventNdjsonLogger";
import { makeAntigravityAdapterLive } from "./Layers/AntigravityAdapter";
import { makeDroidAdapterLive } from "./Layers/DroidAdapter";
import { makeGrokAdapterLive } from "./Layers/GrokAdapter";
import { makeOpenCodeAdapterLive } from "./Layers/OpenCodeAdapter";
import { makePiAdapterLive } from "./Layers/PiAdapter";
import { makeOmpAdapterLive } from "./Layers/OmpAdapter";
import { ProviderAdapterRegistryLive } from "./Layers/ProviderAdapterRegistry";
import { ProviderDiscoveryServiceLive } from "./Layers/ProviderDiscoveryService";
import { ProviderHealthLive } from "./Layers/ProviderHealth";
import { makeDurableProviderServiceLive } from "./Layers/ProviderService";
import {
  ChatGptConnectorLive,
  type ProvidedChatGptConnectorLayer,
} from "./chatgptConnector/Layers/ChatGptConnector";
import {
  ChatGptExternalBrowserLive,
  type ChatGptExternalBrowserLayer,
} from "./chatgptConnector/Layers/ChatGptExternalBrowser";
import { CHATGPT_MAX_WORKERS_DEFAULT } from "@synara/contracts";
import { ProviderSessionDirectoryLive } from "./Layers/ProviderSessionDirectory";
import { ProviderSessionRuntimeRepositoryLive } from "../persistence/Layers/ProviderSessionRuntime";
import { ProviderRuntimeEventRepositoryLive } from "../persistence/Layers/ProviderRuntimeEvents";

export function makeServerProviderLayer(
  options: {
    readonly agentGatewayCredentialsLayer?: typeof AgentGatewayCredentialsWithSecretsLive;
    /**
     * Shared ChatGPT connector layer. `makeServerApplicationLayers` builds it
     * once so the provider adapter and provider health observe one instance
     * (one decrypted secret, one tunnel process).
     */
    readonly chatGptConnectorLayer?: ProvidedChatGptConnectorLayer;
    /** Shared default-browser bridge used by the ChatGPT adapter and login RPC. */
    readonly chatGptExternalBrowserLayer?: ChatGptExternalBrowserLayer;
  } = {},
) {
  return Effect.gen(function* () {
    const credentials = yield* ProviderCredentials;
    const serverSettings = yield* ServerSettingsService;
    yield* serverSettings.start.pipe(Effect.orDie);
    const changes = yield* serverSettings.subscribeChanges;
    let idleTimeout = (yield* serverSettings.getSettings.pipe(Effect.orDie)).turnIdleTimeout;
    yield* changes.pipe(
      Stream.runForEach((settings) =>
        Effect.sync(() => {
          idleTimeout = settings.turnIdleTimeout;
        }),
      ),
      Effect.forkScoped,
    );
    const watchdogOptions = { readTurnIdleTimeout: () => idleTimeout };

    const resolveProviderServerPassword = makeProviderServerPasswordResolver(credentials);
    const serverConfig = yield* ServerConfig;
    const { logProviderEvents, providerEventLogPath, stateDir } = serverConfig;
    const nativeEventLogger = logProviderEvents
      ? yield* makeEventNdjsonLogger(providerEventLogPath, {
          stream: "native",
        })
      : undefined;
    const canonicalEventLogger = logProviderEvents
      ? yield* makeEventNdjsonLogger(providerEventLogPath, {
          stream: "canonical",
        })
      : undefined;
    const providerSessionDirectoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(ProviderSessionRuntimeRepositoryLive),
    );
    // Gives gateway-capable sessions their thread-scoped synara_* credentials.
    // OpenCode isolates managed servers before installing MCP; Pi projects
    // the same MCP catalog/dispatcher through its native custom-tool API.
    const agentGatewayCredentialsLayer =
      options.agentGatewayCredentialsLayer ?? AgentGatewayCredentialsWithSecretsLive;
    // Provider turn inactivity timeouts follow Settings (upstream #2518).
    const settingsLayer = Layer.succeed(ServerSettingsService, serverSettings);
    const providerHealthLayer = ProviderHealthLive.pipe(Layer.provide(settingsLayer));
    const timedAdapterOptions = {
      ...watchdogOptions,
      ...(nativeEventLogger ? { nativeEventLogger } : {}),
    };
    const codexAdapterLayer = makeCodexAdapterLive(timedAdapterOptions).pipe(
      Layer.provide(agentGatewayCredentialsLayer),
    );
    // ORQ-34: the same TrapFastWorkerSlotsLive value the gateway graph uses,
    // so both sides share one registry.
    const claudeAdapterLayer = makeClaudeAdapterLive(
      nativeEventLogger ? { nativeEventLogger } : undefined,
    ).pipe(
      Layer.provide(agentGatewayCredentialsLayer),
      Layer.provide(TrapFastWorkerSlotsLive),
      // The Claude adapter reads provider health when it is available (upstream).
      Layer.provide(providerHealthLayer),
    );
    const openCodeAdapterLayer = makeOpenCodeAdapterLive({
      ...(nativeEventLogger ? { nativeEventLogger } : {}),
      resolveServerPassword: resolveProviderServerPassword,
    }).pipe(Layer.provide(agentGatewayCredentialsLayer));
    const antigravityAdapterLayer = makeAntigravityAdapterLive(watchdogOptions).pipe(
      Layer.provide(agentGatewayCredentialsLayer),
    );
    const grokAdapterLayer = makeGrokAdapterLive({}, timedAdapterOptions).pipe(
      Layer.provide(agentGatewayCredentialsLayer),
    );
    const droidAdapterLayer = makeDroidAdapterLive({}, timedAdapterOptions).pipe(
      Layer.provide(agentGatewayCredentialsLayer),
    );
    const cursorAdapterLayer = makeCursorAdapterLive({}, timedAdapterOptions).pipe(
      Layer.provide(agentGatewayCredentialsLayer),
    );
    const devinAdapterLayer = makeDevinAdapterLive({}, timedAdapterOptions).pipe(
      Layer.provide(agentGatewayCredentialsLayer),
    );
    const piAdapterLayer = makePiAdapterLive(
      nativeEventLogger ? { nativeEventLogger } : undefined,
    ).pipe(Layer.provide(agentGatewayCredentialsLayer));
    const fallbackChatGptConnectorLayer: ProvidedChatGptConnectorLayer = ChatGptConnectorLive.pipe(
      Layer.provide(Layer.orDie(ProviderCredentialsLive)),
    );
    const chatGptConnectorLayer: ProvidedChatGptConnectorLayer =
      options.chatGptConnectorLayer ?? fallbackChatGptConnectorLayer;
    const chatGptExternalBrowserLayer: ChatGptExternalBrowserLayer =
      options.chatGptExternalBrowserLayer ??
      ChatGptExternalBrowserLive.pipe(Layer.provide(agentGatewayCredentialsLayer));
    const chatGptAdapterLayer = makeChatGptAdapterLive({
      resolveMaxWorkers: () =>
        serverSettings.getSettings.pipe(
          Effect.map((settings) =>
            settings.providers.chatgpt.maxWorkers > 0
              ? Math.min(8, settings.providers.chatgpt.maxWorkers)
              : CHATGPT_MAX_WORKERS_DEFAULT,
          ),
          Effect.orDie,
        ),
    }).pipe(Layer.provide(chatGptConnectorLayer), Layer.provide(chatGptExternalBrowserLayer));
    const ompAdapterLayer = makeOmpAdapterLive({}, timedAdapterOptions).pipe(
      Layer.provide(agentGatewayCredentialsLayer),
    );
    const adapterRegistryLayer = ProviderAdapterRegistryLive.pipe(
      Layer.provide(codexAdapterLayer),
      Layer.provide(claudeAdapterLayer),
      Layer.provide(cursorAdapterLayer),
      Layer.provide(devinAdapterLayer),
      Layer.provide(antigravityAdapterLayer),
      Layer.provide(grokAdapterLayer),
      Layer.provide(droidAdapterLayer),
      Layer.provide(openCodeAdapterLayer),
      Layer.provide(piAdapterLayer),
      Layer.provide(chatGptAdapterLayer),
      Layer.provide(ompAdapterLayer),
      Layer.provideMerge(providerSessionDirectoryLayer),
      Layer.provide(Layer.succeed(ServerSettingsService, serverSettings)),
    );
    const providerServiceLayer = makeDurableProviderServiceLive({
      codexImportHome: resolveCodexImportHome(stateDir),
      isMateCoordinator: yield* makeMateCoordinatorLookup,
      ...(canonicalEventLogger ? { canonicalEventLogger } : {}),
    }).pipe(
      Layer.provide(adapterRegistryLayer),
      Layer.provide(providerSessionDirectoryLayer),
      Layer.provide(ProviderRuntimeEventRepositoryLive),
      // Same layer value as the runtime services graph, so Effect shares one registry.
      Layer.provide(SecretValueRegistryLive),
      // Provider sessions resolve persisted provider-instance settings before launch.
      Layer.provide(Layer.succeed(ServerSettingsService, serverSettings)),
      Layer.provide(ServerSecretStoreLive),
      Layer.provide(Layer.succeed(ServerConfig, serverConfig)),
    );
    const providerDiscoveryLayer = ProviderDiscoveryServiceLive.pipe(
      Layer.provide(Layer.mergeAll(adapterRegistryLayer, providerHealthLayer, settingsLayer)),
    );
    return Layer.mergeAll(
      providerServiceLayer,
      providerDiscoveryLayer,
      adapterRegistryLayer,
      providerSessionDirectoryLayer,
    );
  }).pipe(Effect.provide(ProviderCredentialsLive.pipe(Layer.orDie)), Layer.unwrap);
}
