// FILE: hostedWorkspaceRequest.ts
// Purpose: One JSON request to the agentes.chat private API with the hosted workspace
//          partition's session cookie. The cookie stays inside the Electron session; callers
//          only ever see the parsed body or the HTTP status.
// Layer: Desktop main process
// Exports: requestHostedWorkspaceJson, HostedWorkspaceHttpError

const MAX_RESPONSE_CHARACTERS = 2 * 1024 * 1024;

/** A non-2xx answer; the caller maps the status to its own wording. */
export class HostedWorkspaceHttpError extends Error {
  constructor(readonly status: number) {
    super(`The workspace request failed (${status}).`);
    this.name = "HostedWorkspaceHttpError";
  }
}

export async function requestHostedWorkspaceJson(
  hostedFetch: typeof fetch,
  origin: string,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<any> {
  const response = await hostedFetch(new URL(path, origin), {
    method,
    credentials: "include",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: {
      Origin: origin,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new HostedWorkspaceHttpError(response.status);
  if (response.status === 204) return null;
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body ?? []) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > MAX_RESPONSE_CHARACTERS)
      throw new Error("Workspace response exceeds the limit.");
  }
  text += decoder.decode();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Invalid workspace response.");
  }
}
