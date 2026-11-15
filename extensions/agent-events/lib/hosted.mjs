export function validateWorker(worker) {
  if (!worker || typeof worker.token !== "string" || worker.token.length < 32)
    throw new Error("Invalid worker credential");
  let origin;
  try {
    origin = new URL(worker.origin);
  } catch {
    throw new Error("Invalid worker origin");
  }
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    throw new Error("Worker origin must be HTTPS");
  return origin.origin;
}

export async function pollHosted(worker, reports, { fetchImpl = fetch, signal } = {}) {
  const origin = validateWorker(worker);
  let response;
  try {
    response = await fetchImpl(`${origin}/api/app/synara-event-worker/poll`, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${worker.token}`,
        origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reports }),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error("Worker rejected");
    const result = await response.json();
    if (!Array.isArray(result.sources) || result.sources.length > 50)
      throw new Error("Invalid source list");
    return result.sources.map((source) => {
      const { workerId: _workerId, ...definition } = source;
      if (definition.type === "discord") {
        definition.cliPath = worker.discordCliPath;
        return definition;
      }
      if (definition.type === "gmail") {
        definition.container = worker.googleContainer;
        return definition;
      }
      throw new Error("Unsupported source");
    });
  } catch {
    throw new Error("Cannot synchronize hosted triggers; no events delivered");
  }
}
