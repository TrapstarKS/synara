// Scopes the API to the environment of the open thread. Outside a provider, and
// for the local environment, `useEnvironmentApi` returns the window's current
// API, so `readNativeApi`/`ensureNativeApi` callers are unaffected.
import type { EnvironmentId } from "@synara/contracts";
import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { readExecutionContext } from "../hosts/executionContext";
import {
  LOCAL_ENVIRONMENT_API,
  createPeerEnvironmentApi,
  getSharedPeerEnvironmentApi,
  type CreatePeerTransport,
  type EnvironmentApi,
} from "./environmentApi";
import { useEnvironmentRegistry } from "./environmentRegistry";

const EnvironmentApiContext = createContext<EnvironmentApi>(LOCAL_ENVIRONMENT_API);

export function useEnvironmentApi(): EnvironmentApi {
  return useContext(EnvironmentApiContext);
}

/** Null, the registered local id, or the frozen execution id all mean "this window". */
export function resolvesToLocalEnvironment(
  environmentId: EnvironmentId | null | undefined,
  registeredLocalId: EnvironmentId | null,
): boolean {
  if (!environmentId) return true;
  if (environmentId === registeredLocalId) return true;
  return environmentId === readExecutionContext()?.execution.environmentId;
}

export function useIsLocalEnvironment(environmentId: EnvironmentId | null | undefined): boolean {
  const registeredLocalId = useEnvironmentRegistry((state) => state.local?.environmentId ?? null);
  return resolvesToLocalEnvironment(environmentId, registeredLocalId);
}

export function EnvironmentApiProvider(props: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly children: ReactNode;
  /** Test seam; defaults to the window's shared handle (one `WsTransport` on the relay). */
  readonly createTransport?: CreatePeerTransport;
}) {
  const { environmentId } = props;
  const createTransport = props.createTransport;
  const isLocal = useIsLocalEnvironment(environmentId);
  const peerApi = useMemo(
    () =>
      isLocal || !environmentId
        ? null
        : createTransport
          ? createPeerEnvironmentApi(environmentId, createTransport)
          : getSharedPeerEnvironmentApi(environmentId),
    [isLocal, environmentId, createTransport],
  );
  // Leaving the thread (or switching environment) disposes the peer transport.
  useEffect(() => peerApi?.retain(), [peerApi]);
  return (
    <EnvironmentApiContext.Provider value={peerApi ?? LOCAL_ENVIRONMENT_API}>
      {props.children}
    </EnvironmentApiContext.Provider>
  );
}
