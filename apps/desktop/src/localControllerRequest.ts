interface LocalController {
  readonly origin: string;
  readonly bootstrapCredential: string;
  readonly identity: object;
}

const sameController = (left: LocalController, right: LocalController | null) =>
  right !== null &&
  left.identity === right.identity &&
  left.origin === right.origin &&
  left.bootstrapCredential === right.bootstrapCredential;

/** Owner sessions stay in the main process and belong to one backend lifetime. */
export function createLocalControllerRequest(options: {
  readonly controller: () => LocalController | null;
  readonly fetch?: typeof fetch;
}): (path: string, body?: unknown) => Promise<unknown> {
  const request = options.fetch ?? fetch;
  type Session = { controller: LocalController; token: string; expiresAt: number };
  let session: Session | undefined;
  let issuing: { controller: LocalController; promise: Promise<Session> } | undefined;
  const assertCurrent = (controller: LocalController) => {
    if (!sameController(controller, options.controller()))
      throw new Error("Synara restarted during connection setup. Try again.");
  };
  const authenticate = async (controller: LocalController): Promise<Session> => {
    assertCurrent(controller);
    if (
      session &&
      sameController(controller, session.controller) &&
      session.expiresAt > Date.now() + 30_000
    )
      return session;
    if (issuing && sameController(controller, issuing.controller)) return issuing.promise;
    const promise = (async () => {
      const response = await request(new URL("/api/auth/bootstrap/bearer", controller.origin), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential: controller.bootstrapCredential }),
      });
      if (!response.ok) throw new Error("Synara connection authentication failed.");
      const value = (await response.json()) as {
        role?: string;
        sessionToken?: string;
        expiresAt?: string;
      };
      const expiresAt = Date.parse(value.expiresAt ?? "");
      if (
        value.role !== "owner" ||
        typeof value.sessionToken !== "string" ||
        !value.sessionToken ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now()
      )
        throw new Error("Synara owner authentication required.");
      assertCurrent(controller);
      session = { controller, token: value.sessionToken, expiresAt };
      return session;
    })();
    issuing = { controller, promise };
    try {
      return await promise;
    } finally {
      if (issuing?.promise === promise) issuing = undefined;
    }
  };
  return async (path, body) => {
    const controller = options.controller();
    if (!controller) throw new Error("Synara is still starting.");
    let authenticated = await authenticate(controller);
    for (let attempt = 0; attempt < 2; attempt++) {
      assertCurrent(controller);
      const response = await request(new URL(path, controller.origin), {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          Authorization: `Bearer ${authenticated.token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assertCurrent(controller);
      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel();
        if (session === authenticated) session = undefined;
        authenticated = await authenticate(controller);
        continue;
      }
      if (!response.ok) throw new Error(`Synara connection setup failed (${response.status}).`);
      const value: unknown = await response.json();
      assertCurrent(controller);
      return value;
    }
    throw new Error("Synara connection authentication failed.");
  };
}
