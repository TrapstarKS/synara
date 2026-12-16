import { getScrollContainer } from "./useTailAnchorScroll";
import { usePortalWindow } from "../ui/portalContainer";
import type { LegendListRef } from "@legendapp/list/react";
import type { EnvironmentId, ThreadId } from "@synara/contracts";
import { Debouncer } from "@tanstack/react-pacer";
import type { RefObject } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type PointerEvent,
  type WheelEvent,
} from "react";
import { isScrollContainerNearBottom } from "../../chat-scroll";
import { isEditableEventTarget } from "../../lib/editableEventTarget";
import type { TimelineEntry } from "../../session-logic";
import { buildTranscriptAutoFollowSignal, buildTranscriptTailKey } from "../ChatView.logic";
import {
  scrollTranscriptToSettledEnd,
  stopTranscriptScrollAtCurrentOffset,
  transcriptScrollKey,
} from "./transcriptScroll";

interface ChatTranscriptScrollInput {
  activeThreadId: ThreadId | null;
  /** The computer the thread lives on; `null` or omitted is the local one. */
  activeEnvironmentId?: EnvironmentId | null;
  legendListRef: RefObject<LegendListRef | null>;
  timelineEntries: readonly TimelineEntry[];
  hasStreamingAssistantText: boolean;
  composerTranscriptInsetPx: number;
  isInactiveSplitPane: boolean;
}

interface TranscriptScrollGesture {
  container: HTMLElement;
  scrollTop: number;
  wasFollowing: boolean;
  keyboard?: boolean;
}

export function useChatTranscriptScroll({
  activeThreadId,
  activeEnvironmentId: activeEnvironmentIdInput,
  legendListRef,
  timelineEntries,
  hasStreamingAssistantText,
  composerTranscriptInsetPx,
  isInactiveSplitPane,
}: ChatTranscriptScrollInput) {
  // Not a destructuring default: React Compiler cannot lower one (chatHotPath.compiler.test.ts).
  const activeEnvironmentId = activeEnvironmentIdInput ?? null;
  const ownerWindow = usePortalWindow();
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  // Scroll state belongs to one thread on one computer: a local and a remote
  // thread can share an id, and neither may inherit the other's follow state.
  const scrollKey = transcriptScrollKey(
    activeThreadId === null
      ? null
      : { environmentId: activeEnvironmentId, threadId: activeThreadId },
  );
  const isAtEndRef = useRef(true);
  const autoFollowScrollKeyRef = useRef<string | null>(null);
  const pendingInteractionAnchorRef = useRef<{
    element: HTMLElement;
    top: number;
  } | null>(null);
  const pendingInteractionAnchorFrameRef = useRef<number | null>(null);
  const pendingFollowCorrectionTimerRef = useRef<number | null>(null);
  const cancelPendingFollowCorrection = useCallback(() => {
    if (pendingFollowCorrectionTimerRef.current !== null) {
      window.clearTimeout(pendingFollowCorrectionTimerRef.current);
      pendingFollowCorrectionTimerRef.current = null;
    }
  }, []);
  // Created once: a ref's initial argument would build a discarded debouncer every render.
  const [scrollToBottomDebouncer] = useState(
    () => new Debouncer(() => setShowScrollToBottom(true), { wait: 150 }),
  );
  const showScrollDebouncer = useRef(scrollToBottomDebouncer);

  useEffect(() => {
    const scrollDebouncer = showScrollDebouncer.current;
    return () => {
      scrollDebouncer.cancel();
      cancelPendingFollowCorrection();
      const pendingFrame = pendingInteractionAnchorFrameRef.current;
      if (pendingFrame !== null) {
        window.cancelAnimationFrame(pendingFrame);
      }
    };
  }, [cancelPendingFollowCorrection]);

  const tailAnchorScrollInFlightRef = useRef(false);

  const programmaticScrollUntilRef = useRef(0);
  // React renders external-store changes before the next frame, and flushSync is rejected when a gesture lands inside a commit.
  const [detachedStore] = useState(createTranscriptDetachedStore);
  const isUserScrollDetached = useSyncExternalStore(
    detachedStore.subscribe,
    detachedStore.get,
    detachedStore.get,
  );
  const isUserScrollDetachedRef = useRef(isUserScrollDetached);
  const setTranscriptScrollDetached = useCallback(
    (detached: boolean) => {
      isUserScrollDetachedRef.current = detached;
      detachedStore.set(detached);
    },
    [detachedStore],
  );
  const pendingScrollGestureRef = useRef<TranscriptScrollGesture | null>(null);
  const capturedWheelGestureRef = useRef<{
    event: globalThis.WheelEvent;
    gesture: TranscriptScrollGesture;
  } | null>(null);
  const pendingScrollGestureFrameRef = useRef<number | null>(null);
  const pendingBlankPointerGestureRef = useRef<{
    container: HTMLElement;
    scrollTop: number;
  } | null>(null);
  const cancelPendingScrollGesture = useCallback(() => {
    const frameId = pendingScrollGestureFrameRef.current;
    if (frameId !== null) window.cancelAnimationFrame(frameId);
    pendingScrollGestureFrameRef.current = null;
    pendingScrollGestureRef.current = null;
  }, []);
  useEffect(() => cancelPendingScrollGesture, [scrollKey, cancelPendingScrollGesture]);
  // The arrow's smooth jump is followed by one exact settle after LegendList
  // has measured the tail. A user gesture invalidates that pending settle.
  const settledScrollRequestRef = useRef(0);
  const settledScrollInFlightRef = useRef(false);
  const animateNextAutoFollowScrollRef = useRef(false);
  const scrollToEnd = useCallback(
    (animated = false) => {
      programmaticScrollUntilRef.current = performance.now() + 200;
      legendListRef.current?.scrollToEnd?.({ animated });
    },
    [legendListRef],
  );
  const armTranscriptAutoFollow = useCallback(
    (targetThreadId: ThreadId, animated = false) => {
      cancelPendingScrollGesture();
      cancelPendingFollowCorrection();
      // A send arms follow for a thread in this transcript's environment.
      autoFollowScrollKeyRef.current = transcriptScrollKey({
        environmentId: activeEnvironmentId,
        threadId: targetThreadId,
      });
      animateNextAutoFollowScrollRef.current = animated;
      isAtEndRef.current = true;
      setTranscriptScrollDetached(false);
      showScrollDebouncer.current.cancel();
      setShowScrollToBottom(false);
    },
    [
      activeEnvironmentId,
      cancelPendingScrollGesture,
      cancelPendingFollowCorrection,
      setTranscriptScrollDetached,
    ],
  );
  const clearTranscriptAutoFollow = useCallback(() => {
    cancelPendingScrollGesture();
    cancelPendingFollowCorrection();
    const scrollTarget = settledScrollInFlightRef.current ? legendListRef.current : null;
    autoFollowScrollKeyRef.current = null;
    animateNextAutoFollowScrollRef.current = false;
    settledScrollRequestRef.current += 1;
    settledScrollInFlightRef.current = false;
    programmaticScrollUntilRef.current = 0;
    tailAnchorScrollInFlightRef.current = false;
    const container = getScrollContainer(legendListRef);
    const detached = container !== null && container.scrollHeight > container.clientHeight + 1;
    if (detached !== isUserScrollDetachedRef.current) {
      setTranscriptScrollDetached(detached);
    }
    if (scrollTarget) {
      void stopTranscriptScrollAtCurrentOffset(scrollTarget);
    }
  }, [
    legendListRef,
    cancelPendingScrollGesture,
    cancelPendingFollowCorrection,
    setTranscriptScrollDetached,
  ]);
  const onTranscriptNavigate = useCallback(() => {
    clearTranscriptAutoFollow();
    isAtEndRef.current = false;
    showScrollDebouncer.current.maybeExecute();
  }, [clearTranscriptAutoFollow]);
  const transcriptMessageCount = useMemo(
    () => timelineEntries.filter((entry) => entry.kind === "message").length,
    [timelineEntries],
  );
  const latestTranscriptMessage = useMemo(() => {
    for (let index = timelineEntries.length - 1; index >= 0; index -= 1) {
      const entry = timelineEntries[index];
      if (entry?.kind === "message") {
        return entry.message;
      }
    }
    return null;
  }, [timelineEntries]);
  const transcriptTailKey = buildTranscriptTailKey(latestTranscriptMessage);
  const transcriptAutoFollowSignal = buildTranscriptAutoFollowSignal({
    messageCount: transcriptMessageCount,
    tailKey: transcriptTailKey,
  });
  const onIsAtEndChange = useCallback(
    (isAtEnd: boolean) => {
      const container = getScrollContainer(legendListRef);
      const pending = pendingScrollGestureRef.current;
      if (pending && container === pending.container) {
        // Key and wheel scrolling can begin after their input event. A stale
        // at-end notification cannot revoke ownership before movement settles.
        if (
          container.scrollTop >= pending.scrollTop - 1 ||
          isScrollContainerNearBottom(container, 1)
        )
          return;
        pendingScrollGestureRef.current = null;
      }
      if (!isAtEnd && !isUserScrollDetachedRef.current) {
        if (
          hasStreamingAssistantText &&
          container !== null &&
          !isScrollContainerNearBottom(container, 1) &&
          !tailAnchorScrollInFlightRef.current &&
          !settledScrollInFlightRef.current &&
          pendingFollowCorrectionTimerRef.current === null
        ) {
          // Preserve the only notification of a growing live row during the native-scroll guard; keep its throttle instead of retrying per frame.
          const request = settledScrollRequestRef.current;
          const correctAtEnd = () => {
            pendingFollowCorrectionTimerRef.current = null;
            if (
              request !== settledScrollRequestRef.current ||
              isUserScrollDetachedRef.current ||
              tailAnchorScrollInFlightRef.current ||
              settledScrollInFlightRef.current ||
              getScrollContainer(legendListRef) !== container ||
              isScrollContainerNearBottom(container, 1)
            )
              return;
            const remainingGuardMs = programmaticScrollUntilRef.current - performance.now();
            if (remainingGuardMs > 0) {
              pendingFollowCorrectionTimerRef.current = window.setTimeout(
                correctAtEnd,
                remainingGuardMs,
              );
              return;
            }
            scrollToEnd();
          };
          pendingFollowCorrectionTimerRef.current = window.setTimeout(
            correctAtEnd,
            Math.max(0, programmaticScrollUntilRef.current - performance.now()),
          );
        }
        return;
      }
      if (
        !isAtEnd &&
        (tailAnchorScrollInFlightRef.current ||
          settledScrollInFlightRef.current ||
          performance.now() < programmaticScrollUntilRef.current)
      ) {
        return;
      }
      // The list can report its content end while the viewport is still in the bottom inset; a detached reader resumes only at the true bottom.
      const atEnd =
        isAtEnd &&
        (!isUserScrollDetachedRef.current ||
          !container ||
          isScrollContainerNearBottom(container, 1));
      if (atEnd === isAtEndRef.current && (!atEnd || !isUserScrollDetachedRef.current)) return;
      if (atEnd) {
        setTranscriptScrollDetached(false);
        showScrollDebouncer.current.cancel();
        setShowScrollToBottom(false);
      } else {
        // Layout changes can briefly leave the end during output; only user gestures detach live follow.
        showScrollDebouncer.current.maybeExecute();
      }
      isAtEndRef.current = atEnd;
    },
    [legendListRef, hasStreamingAssistantText, scrollToEnd, setTranscriptScrollDetached],
  );
  const cancelPendingInteractionAnchorAdjustment = useCallback(() => {
    const pendingFrame = pendingInteractionAnchorFrameRef.current;
    if (pendingFrame === null) return;
    pendingInteractionAnchorFrameRef.current = null;
    window.cancelAnimationFrame(pendingFrame);
  }, []);
  const onMessagesClickCaptureBase = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const scrollContainer = getScrollContainer(legendListRef);
      if (!scrollContainer || !(event.target instanceof ownerWindow.Element)) return;

      const trigger = event.target.closest<HTMLElement>(
        "button, summary, [role='button'], [data-scroll-anchor-target]",
      );
      if (!trigger || !scrollContainer.contains(trigger)) return;
      if (trigger.closest("[data-scroll-anchor-ignore]")) return;

      pendingInteractionAnchorRef.current = {
        element: trigger,
        top: trigger.getBoundingClientRect().top,
      };

      cancelPendingInteractionAnchorAdjustment();
      pendingInteractionAnchorFrameRef.current = window.requestAnimationFrame(() => {
        pendingInteractionAnchorFrameRef.current = null;
        const anchor = pendingInteractionAnchorRef.current;
        pendingInteractionAnchorRef.current = null;
        const activeScrollContainer = getScrollContainer(legendListRef);
        if (!activeScrollContainer || !anchor) return;
        if (!anchor.element.isConnected || !activeScrollContainer.contains(anchor.element)) return;

        const nextTop = anchor.element.getBoundingClientRect().top;
        const delta = nextTop - anchor.top;
        if (Math.abs(delta) < 0.5) return;

        activeScrollContainer.scrollTop += delta;
      });
    },
    [ownerWindow, legendListRef, cancelPendingInteractionAnchorAdjustment],
  );
  const onMessagesPointerDownBase = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const container = legendListRef.current?.getScrollableNode();
      const wasFollowing =
        isAtEndRef.current &&
        !isUserScrollDetachedRef.current &&
        !settledScrollInFlightRef.current &&
        !tailAnchorScrollInFlightRef.current;
      pendingBlankPointerGestureRef.current =
        wasFollowing && container instanceof HTMLElement && event.target === container
          ? { container, scrollTop: container.scrollTop }
          : null;
      clearTranscriptAutoFollow();
    },
    [clearTranscriptAutoFollow, legendListRef],
  );
  const releaseTranscriptScrollGesture = useCallback(() => {
    const state = legendListRef.current?.getState();
    if (state) onIsAtEndChange(state.isAtEnd);
  }, [legendListRef, onIsAtEndChange]);
  const onMessagesPointerCancelBase = useCallback(() => {
    pendingBlankPointerGestureRef.current = null;
    releaseTranscriptScrollGesture();
  }, [releaseTranscriptScrollGesture]);
  const onMessagesPointerUpBase = useCallback(() => {
    const origin = pendingBlankPointerGestureRef.current;
    pendingBlankPointerGestureRef.current = null;
    if (
      origin &&
      legendListRef.current?.getScrollableNode() === origin.container &&
      origin.container.scrollTop >= origin.scrollTop &&
      window.getSelection()?.isCollapsed !== false
    ) {
      setTranscriptScrollDetached(false);
      onIsAtEndChange(true);
      scrollToEnd();
      return;
    }
    releaseTranscriptScrollGesture();
  }, [
    legendListRef,
    onIsAtEndChange,
    releaseTranscriptScrollGesture,
    scrollToEnd,
    setTranscriptScrollDetached,
  ]);
  const onMessagesScrollBase = useCallback(() => {}, []);
  const onMessagesTouchEndBase = releaseTranscriptScrollGesture;
  const onMessagesTouchMoveBase = useCallback(() => {
    clearTranscriptAutoFollow();
  }, [clearTranscriptAutoFollow]);
  const onMessagesTouchStartBase = useCallback(() => {
    clearTranscriptAutoFollow();
  }, [clearTranscriptAutoFollow]);
  // A gesture starting over a viewport above the end is reading and must not snap back; layout can move a follower without a gesture.
  const isFollowingFromViewport = useCallback(
    (container: HTMLElement) =>
      isAtEndRef.current &&
      !isUserScrollDetachedRef.current &&
      isScrollContainerNearBottom(container, container.clientHeight),
    [],
  );
  const onMessagesScrollGesture = useCallback(
    (upward: boolean, capturedOrigin?: TranscriptScrollGesture) => {
      const container = getScrollContainer(legendListRef);
      if (!container) return;
      if (!upward && isAtEndRef.current && isScrollContainerNearBottom(container, 1)) return;
      const pending = pendingScrollGestureRef.current;
      const origin =
        pending?.container === container
          ? pending
          : (capturedOrigin ?? {
              container,
              scrollTop: container.scrollTop,
              // A just-received block can grow before the list follows it. Keep
              // ownership from before the gesture; transient distance is not a
              // user's decision to leave the live edge.
              wasFollowing:
                isFollowingFromViewport(container) &&
                (!upward || isScrollContainerNearBottom(container, 1)) &&
                !settledScrollInFlightRef.current &&
                !tailAnchorScrollInFlightRef.current,
            });
      clearTranscriptAutoFollow();
      pendingScrollGestureRef.current = origin;
      // Native scrolling can settle on the next rendering pass. Keep one
      // pending check per gesture burst, preserving ownership from its first event.
      // Wheel scrolling can begin after the input event and more than two frames
      // later. Restore a no-op only after that native input window, like keyup.
      const deadline = performance.now() + 150;
      const checkGesture = () => {
        pendingScrollGestureFrameRef.current = null;
        if (pendingScrollGestureRef.current !== origin) return;
        const movedUp = container.scrollTop < origin.scrollTop - 1;
        if (!movedUp && performance.now() < deadline) {
          pendingScrollGestureFrameRef.current = window.requestAnimationFrame(checkGesture);
          return;
        }
        pendingScrollGestureRef.current = null;
        if (origin.wasFollowing && !movedUp) {
          // A nested or no-op wheel must not strand follow, even if new text
          // increased the distance from the bottom while the gesture settled.
          setTranscriptScrollDetached(false);
          onIsAtEndChange(true);
          scrollToEnd();
        } else {
          releaseTranscriptScrollGesture();
        }
      };
      pendingScrollGestureFrameRef.current = window.requestAnimationFrame(checkGesture);
    },
    [
      legendListRef,
      clearTranscriptAutoFollow,
      isFollowingFromViewport,
      onIsAtEndChange,
      releaseTranscriptScrollGesture,
      scrollToEnd,
      setTranscriptScrollDetached,
    ],
  );
  const onMessagesWheelBase = useCallback(
    (event: WheelEvent<HTMLDivElement>) => {
      const captured = capturedWheelGestureRef.current;
      capturedWheelGestureRef.current = null;
      // Horizontal scroll, zoom, and scrolling down at the end do not leave it.
      if (event.ctrlKey || event.deltaY === 0) return;
      onMessagesScrollGesture(
        event.deltaY < 0,
        captured?.event === event.nativeEvent ? captured.gesture : undefined,
      );
    },
    [onMessagesScrollGesture],
  );
  useEffect(() => {
    // React's passive wheel listener may run after compositor scrolling. Capture
    // the actual pre-scroll offset before native scrolling can change it, so an
    // upward wheel is not mistaken for a no-op that should resume live follow.
    const captureWheelOrigin = (event: globalThis.WheelEvent) => {
      const container = legendListRef.current?.getScrollableNode();
      if (
        !(container instanceof HTMLElement) ||
        !(event.target instanceof Node) ||
        !container.contains(event.target) ||
        event.ctrlKey ||
        event.deltaY === 0
      )
        return;
      capturedWheelGestureRef.current = {
        event,
        gesture: {
          container,
          scrollTop: container.scrollTop,
          wasFollowing:
            isAtEndRef.current &&
            !isUserScrollDetachedRef.current &&
            !settledScrollInFlightRef.current &&
            !tailAnchorScrollInFlightRef.current,
        },
      };
    };
    window.addEventListener("wheel", captureWheelOrigin, { capture: true, passive: false });
    return () => {
      window.removeEventListener("wheel", captureWheelOrigin, { capture: true });
      capturedWheelGestureRef.current = null;
    };
  }, [legendListRef]);
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const container = getScrollContainer(legendListRef);
      if (
        !container ||
        !(event.target instanceof ownerWindow.Element) ||
        !container.contains(event.target) ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        isEditableEventTarget(event)
      )
        return;
      if (!["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key))
        return;
      if (event.key === " " && event.target.closest("button, a, [role='button']")) return;
      const upward =
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        event.key === "Home" ||
        (event.key === " " && event.shiftKey);
      if (upward) {
        if (container.scrollTop <= 0) return;
        const pending = pendingScrollGestureRef.current;
        const origin =
          pending?.keyboard && pending.container === container
            ? pending
            : {
                container,
                scrollTop: container.scrollTop,
                wasFollowing: isFollowingFromViewport(container),
                keyboard: true,
              };
        clearTranscriptAutoFollow();
        pendingScrollGestureRef.current = origin;
        isAtEndRef.current = false;
        showScrollDebouncer.current.maybeExecute();
      } else {
        onMessagesScrollGesture(false);
      }
    };
    const releaseKeyboardGesture = () => {
      const origin = pendingScrollGestureRef.current;
      if (!origin?.keyboard) return;
      const previousFrame = pendingScrollGestureFrameRef.current;
      if (previousFrame !== null) window.cancelAnimationFrame(previousFrame);
      const deadline = performance.now() + 150;
      const check = () => {
        pendingScrollGestureFrameRef.current = null;
        if (pendingScrollGestureRef.current !== origin) return;
        const movedUp = origin.container.scrollTop < origin.scrollTop - 1;
        if (!movedUp && performance.now() < deadline) {
          pendingScrollGestureFrameRef.current = window.requestAnimationFrame(check);
          return;
        }
        pendingScrollGestureRef.current = null;
        if (origin.wasFollowing && !movedUp) {
          setTranscriptScrollDetached(false);
          onIsAtEndChange(true);
          scrollToEnd();
        } else {
          releaseTranscriptScrollGesture();
        }
      };
      pendingScrollGestureFrameRef.current = window.requestAnimationFrame(check);
    };
    ownerWindow.addEventListener("keydown", onKeyDown);
    ownerWindow.addEventListener("keyup", releaseKeyboardGesture);
    ownerWindow.addEventListener("blur", releaseKeyboardGesture);
    return () => {
      ownerWindow.removeEventListener("keydown", onKeyDown);
      ownerWindow.removeEventListener("keyup", releaseKeyboardGesture);
      ownerWindow.removeEventListener("blur", releaseKeyboardGesture);
    };
  }, [
    ownerWindow,
    legendListRef,
    clearTranscriptAutoFollow,
    isFollowingFromViewport,
    onIsAtEndChange,
    onMessagesScrollGesture,
    releaseTranscriptScrollGesture,
    scrollToEnd,
    setTranscriptScrollDetached,
  ]);
  // Layout effect declared before the auto-follow effect, which reads the detached ref in the same commit; a passive reset runs too late.
  useLayoutEffect(() => {
    cancelPendingFollowCorrection();
    isAtEndRef.current = true;
    pendingBlankPointerGestureRef.current = null;
    settledScrollRequestRef.current += 1;
    settledScrollInFlightRef.current = false;
    programmaticScrollUntilRef.current = 0;
    setTranscriptScrollDetached(false);
    showScrollDebouncer.current.cancel();
    const settle = window.setTimeout(() => setShowScrollToBottom(false), 0);
    return () => window.clearTimeout(settle);
  }, [scrollKey, cancelPendingFollowCorrection, setTranscriptScrollDetached]);
  useLayoutEffect(() => {
    const shouldFollowPendingTurn =
      scrollKey !== null && autoFollowScrollKeyRef.current === scrollKey;
    if (isUserScrollDetachedRef.current || (!isAtEndRef.current && !shouldFollowPendingTurn)) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      if (tailAnchorScrollInFlightRef.current || isUserScrollDetachedRef.current) {
        return;
      }
      const shouldAnimate = animateNextAutoFollowScrollRef.current;
      animateNextAutoFollowScrollRef.current = false;
      scrollToEnd(shouldAnimate);
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [scrollKey, scrollToEnd, transcriptAutoFollowSignal]);

  // Driven by the committed inset, not a ResizeObserver: the inset lands a render after measurement and would race the scroll.
  const previousComposerTranscriptInsetRef = useRef({
    scrollKey,
    insetPx: composerTranscriptInsetPx,
  });
  useLayoutEffect(() => {
    const previous = previousComposerTranscriptInsetRef.current;
    previousComposerTranscriptInsetRef.current = {
      scrollKey,
      insetPx: composerTranscriptInsetPx,
    };
    if (previous.scrollKey !== scrollKey) return;

    const insetDeltaPx = composerTranscriptInsetPx - previous.insetPx;
    if (isInactiveSplitPane || Math.abs(insetDeltaPx) < 0.5) return;

    const scrollContainer = getScrollContainer(legendListRef);
    if (!scrollContainer) return;
    const wasNearEndBeforeResize = isScrollContainerNearBottom({
      scrollTop: scrollContainer.scrollTop,
      clientHeight: scrollContainer.clientHeight,
      scrollHeight: scrollContainer.scrollHeight - insetDeltaPx,
    });
    if (!wasNearEndBeforeResize) return;

    // Compensate by the exact inset delta: LegendList re-measures on its own schedule, so an end-scroll now would land short of the tail.
    programmaticScrollUntilRef.current = performance.now() + 200;
    scrollContainer.scrollTop += insetDeltaPx;
  }, [legendListRef, scrollKey, composerTranscriptInsetPx, isInactiveSplitPane]);

  const onScrollToBottom = useCallback(() => {
    cancelPendingScrollGesture();
    cancelPendingFollowCorrection();
    tailAnchorScrollInFlightRef.current = false;
    setTranscriptScrollDetached(false);
    isAtEndRef.current = true;
    showScrollDebouncer.current.cancel();
    setShowScrollToBottom(false);
    const target = legendListRef.current;
    if (!target) {
      return;
    }

    const requestId = settledScrollRequestRef.current + 1;
    settledScrollRequestRef.current = requestId;
    settledScrollInFlightRef.current = true;
    programmaticScrollUntilRef.current = performance.now() + 200;
    void scrollTranscriptToSettledEnd({
      target,
      isCurrent: () =>
        settledScrollRequestRef.current === requestId && legendListRef.current === target,
      beforeFinalScroll: () => {
        programmaticScrollUntilRef.current = performance.now() + 200;
      },
    })
      .then((settled) => {
        if (settledScrollRequestRef.current !== requestId) {
          return;
        }
        settledScrollInFlightRef.current = false;
        if (!settled) {
          return;
        }
        isAtEndRef.current = true;
        showScrollDebouncer.current.cancel();
        setShowScrollToBottom(false);
      })
      .catch(() => {
        if (settledScrollRequestRef.current === requestId) {
          settledScrollInFlightRef.current = false;
        }
      });
  }, [
    legendListRef,
    cancelPendingScrollGesture,
    cancelPendingFollowCorrection,
    setTranscriptScrollDetached,
  ]);

  const previousScrollKeyRef = useRef(scrollKey);
  const pendingStreamingScrollKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (previousScrollKeyRef.current !== scrollKey) {
      previousScrollKeyRef.current = scrollKey;
      pendingStreamingScrollKeyRef.current = scrollKey;
    }
    if (
      scrollKey === null ||
      !hasStreamingAssistantText ||
      pendingStreamingScrollKeyRef.current !== scrollKey
    )
      return;
    pendingStreamingScrollKeyRef.current = null;

    let cancelled = false;
    const settleAtEnd = async () => {
      const target = legendListRef.current;
      if (!target) return;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (
          cancelled ||
          tailAnchorScrollInFlightRef.current ||
          isUserScrollDetachedRef.current ||
          legendListRef.current !== target
        )
          return;
        programmaticScrollUntilRef.current = performance.now() + 200;
        await target.scrollToEnd({ animated: false });
        await new Promise<void>((resolve) => {
          window.requestAnimationFrame(() => resolve());
        });
        if (
          cancelled ||
          tailAnchorScrollInFlightRef.current ||
          isUserScrollDetachedRef.current ||
          legendListRef.current !== target
        )
          return;
        const node = getScrollContainer(legendListRef);
        if (node !== null && isScrollContainerNearBottom(node, 1)) return;
      }
    };
    const frameId = window.requestAnimationFrame(() => void settleAtEnd());
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frameId);
    };
  }, [scrollKey, hasStreamingAssistantText, legendListRef]);

  return {
    showScrollToBottom,
    isUserScrollDetached,
    tailAnchorScrollInFlightRef,
    armTranscriptAutoFollow,
    onTranscriptNavigate,
    onIsAtEndChange,
    onScrollToBottom,
    onMessagesClickCaptureBase,
    onMessagesPointerDownBase,
    onMessagesPointerUpBase,
    onMessagesPointerCancelBase,
    onMessagesScrollBase,
    onMessagesTouchEndBase,
    onMessagesTouchMoveBase,
    onMessagesTouchStartBase,
    onMessagesWheelBase,
    onEmbeddedScrollIntent: onMessagesScrollGesture,
  };
}

interface TranscriptDetachedStore {
  get: () => boolean;
  set: (detached: boolean) => void;
  subscribe: (listener: () => void) => () => void;
}

function createTranscriptDetachedStore(): TranscriptDetachedStore {
  let detached = false;
  const listeners = new Set<() => void>();
  return {
    get: () => detached,
    set: (next) => {
      if (next === detached) return;
      detached = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
