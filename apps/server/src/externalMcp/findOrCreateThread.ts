/**
 * BOT-99: `synara_find_or_create_thread` keys one thread per (bot binding, key). The key's
 * thread is created through the `synara_create_task` path under a derived request id, so the
 * operation table is the index: the same key always resolves to the same operation and thread.
 */

/**
 * An archived (or deleted) thread frees its key: the next call moves to the next generation,
 * which has its own request id. The bound keeps a key from cycling without end.
 */
export const MAX_BOT_THREAD_GENERATIONS = 20;

/**
 * Generation 1 is `bot:<bindingId>:<key>`. Later generations mark the binding segment, so a key
 * can never spell another key's generation (keys may contain `:` and `#`).
 */
export function botThreadRequestId(bindingId: string, key: string, generation: number): string {
  return generation <= 1 ? `bot:${bindingId}:${key}` : `bot:${bindingId}#${generation}:${key}`;
}

export function renderBotThreadTitle(template: string, key: string): string {
  return template.replaceAll("{key}", () => key);
}
