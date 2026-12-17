import type {
  AsyncUserInput,
  AsyncUserInputQuestions,
  ThreadAsyncUserInputAnsweredPayload,
  ThreadAsyncUserInputDismissedPayload,
} from "@synara/contracts";

type MessageWithAsyncInput = {
  readonly role: string;
  readonly asyncUserInput?: AsyncUserInput | undefined;
};

export function hasPendingAsyncUserInput(message: MessageWithAsyncInput): boolean {
  return (
    message.role === "assistant" &&
    message.asyncUserInput !== undefined &&
    message.asyncUserInput.response === undefined &&
    !message.asyncUserInput.dismissed
  );
}

/** Keep outstanding questions addressable when the ordinary transcript tail is capped. */
export function retainMessagesWithPendingAsyncInputs<T extends MessageWithAsyncInput>(
  messages: readonly T[],
  limit: number,
): T[] {
  const tailStart = Math.max(0, messages.length - limit);
  return messages.filter(
    (message, index) => index >= tailStart || hasPendingAsyncUserInput(message),
  );
}

export const ASYNC_USER_INPUT_ALREADY_ANSWERED =
  "This asynchronous question has already been answered.";

export const ASYNC_USER_INPUT_NOT_PENDING =
  "None of the selected asynchronous questions are still pending.";

export function mergeAsyncUserInput(
  previous: AsyncUserInput,
  incoming: AsyncUserInput | undefined,
): AsyncUserInput;
export function mergeAsyncUserInput(
  previous: AsyncUserInput | undefined,
  incoming: AsyncUserInput | undefined,
): AsyncUserInput | undefined;
export function mergeAsyncUserInput(
  previous: AsyncUserInput | undefined,
  incoming: AsyncUserInput | undefined,
): AsyncUserInput | undefined {
  if (!previous) return incoming;
  if (!incoming) return previous;
  const previousSequence = previous.responseSequence ?? 0;
  const incomingSequence = incoming.responseSequence ?? 0;
  if (previousSequence > incomingSequence) return previous;
  if (incomingSequence > previousSequence) return incoming;
  return previous.response || previous.dismissed ? previous : incoming;
}

type AsyncUserInputUpdate =
  | typeof ThreadAsyncUserInputAnsweredPayload.Type
  | typeof ThreadAsyncUserInputDismissedPayload.Type;

export function updateAsyncUserInput(
  input: AsyncUserInput,
  payload: AsyncUserInputUpdate,
  sequence: number,
): AsyncUserInput {
  if ("response" in payload) {
    return mergeAsyncUserInput(input, {
      questions: input.questions,
      response: payload.response,
      responseSequence: sequence,
    });
  }
  if (input.response || input.dismissed || (input.responseSequence ?? 0) > sequence) return input;
  return { ...input, dismissed: true, responseSequence: sequence };
}

export function updateAsyncUserInputMessages<
  T extends MessageWithAsyncInput & { readonly id: string },
>(messages: readonly T[], payload: AsyncUserInputUpdate, sequence: number): T[] {
  const targets = new Set<string>(
    "messageIds" in payload ? payload.messageIds : [payload.messageId],
  );
  return messages.map((message) => {
    if (!targets.has(message.id) || message.role !== "assistant" || !message.asyncUserInput)
      return message;
    const asyncUserInput = updateAsyncUserInput(message.asyncUserInput, payload, sequence);
    return asyncUserInput === message.asyncUserInput ? message : { ...message, asyncUserInput };
  });
}

export function clearRemovedAsyncUserInputResponses<
  T extends { readonly asyncUserInput?: AsyncUserInput | undefined },
>(messages: ReadonlyArray<T>, retainedMessageIds: ReadonlySet<string>, sequence: number): T[] {
  return messages.map((message) => {
    const input = message.asyncUserInput;
    if (!input?.response || retainedMessageIds.has(input.response.messageId)) return message;
    return {
      ...message,
      asyncUserInput: { questions: input.questions, responseSequence: sequence },
    };
  });
}

export function formatAsyncUserInputResponse(
  questions: AsyncUserInputQuestions,
  answers: readonly string[],
): string {
  return questions
    .map((question, index) => `${question.title}\n${answers[index] ?? ""}`)
    .join("\n\n");
}
