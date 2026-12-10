import type { ComputerRect, ComputerTarget, ComputerUiNode } from "@synara/contracts";

// Native handles stay inside the server. Neither the provider-facing ref nor
// the public ComputerTarget schema exposes an actuator token.
export interface NativeIdentity {
  readonly token: string;
  /** Driver process generation that issued the token (upstream refs expire with it). */
  readonly generation: string | undefined;
  /** Native actions the backend verified for this element (fork semantic actions). */
  readonly actions?: readonly string[];
  readonly selected?: boolean | undefined;
}
const nativeIdentities = new WeakMap<
  ComputerUiNode,
  NativeIdentity & { readonly actions: readonly string[] }
>();
interface ScrollObservation {
  readonly bounds: ComputerRect;
  readonly desktopEpoch: number;
}
const clippedScrollCenters = new WeakMap<ComputerUiNode, ScrollObservation | null>();
const observedElement = Symbol("computerObservedElement");

type ObservedComputerElement = {
  readonly [observedElement]?: ComputerUiNode;
};

/**
 * Registers a backend-verified element. The string form (token, actions, selected) and the
 * identity form (token, generation, optional actions/selected, scroll observation) are
 * equivalent; a `null` scroll observation marks a clipped center that needs an explicit
 * screenshot point.
 */
export function registerNativeComputerElement(
  node: ComputerUiNode,
  identity: string,
  actions?: readonly string[],
  selected?: boolean,
): void;
export function registerNativeComputerElement(
  node: ComputerUiNode,
  identity: NativeIdentity,
  scrollObservation?: ScrollObservation | null,
): void;
export function registerNativeComputerElement(
  node: ComputerUiNode,
  identity: string | NativeIdentity,
  third?: readonly string[] | ScrollObservation | null,
  selected?: boolean,
): void {
  if (typeof identity === "string") {
    const actions = Array.isArray(third) ? [...(third as readonly string[])] : [];
    nativeIdentities.set(node, { token: identity, generation: undefined, actions, selected });
    return;
  }
  nativeIdentities.set(node, { ...identity, actions: [...(identity.actions ?? [])] });
  const scrollObservation = third as ScrollObservation | null | undefined;
  if (scrollObservation !== undefined) clippedScrollCenters.set(node, scrollObservation);
}

/** Only the backend can establish native addressability; public node JSON cannot. */
export function nativeComputerElementActions(node: ComputerUiNode): readonly string[] | undefined {
  return nativeIdentities.get(node)?.actions;
}

export function nativeComputerElementSelected(node: ComputerUiNode): boolean | undefined {
  return nativeIdentities.get(node)?.selected;
}

export function retainComputerElementRef<T extends object>(ref: T, node: ComputerUiNode): T {
  // Digests are copied when stable refs and wire fields are added. A private
  // enumerable symbol keeps their native identity through those spreads;
  // JSON cannot expose or manufacture it.
  return nativeIdentities.has(node) ? { ...ref, [observedElement]: node } : ref;
}

function observedRefNode(ref: object): ComputerUiNode | undefined {
  return (ref as ObservedComputerElement)[observedElement];
}

export function computerRefNeedsScrollCoordinates(ref: object): boolean {
  const node = observedRefNode(ref);
  return node !== undefined && clippedScrollCenters.get(node) === null;
}

export function observedScrollViewport(
  target: ComputerTarget | null,
): ScrollObservation | undefined {
  const node = target && observedComputerTargetNode(target);
  return node ? (clippedScrollCenters.get(node) ?? undefined) : undefined;
}

export function observedComputerTargetGeneration(target: ComputerTarget): string | undefined {
  const node = observedComputerTargetNode(target);
  return node && nativeIdentities.get(node)?.generation;
}

/** The native token behind an observed ref, or undefined for label-only refs. */
/** The native identity (token and driver generation) behind an observed ref. */
export function computerElementRefIdentity(ref: object): NativeIdentity | undefined {
  const node = observedRefNode(ref);
  return node ? nativeIdentities.get(node) : undefined;
}

export function bindComputerTargetRef(target: ComputerTarget, ref: object): ComputerTarget {
  const node = observedRefNode(ref);
  // Enumerable symbols survive internal object spreads, but JSON/provider
  // serialization cannot carry or manufacture this server-owned binding.
  if (!node) return target;
  const bound: ComputerTarget & ObservedComputerElement = { ...target, [observedElement]: node };
  return bound;
}

export function observedComputerTargetNode(target: ComputerTarget): ComputerUiNode | undefined {
  return (target as ObservedComputerElement)[observedElement];
}
