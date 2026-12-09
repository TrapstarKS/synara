// FILE: trapFastMode.ts
// Purpose: TrapFast instruction blocks and a generic tag-delimited prompt block composer.
// Layer: Provider prompt policy

import { ORCHESTRA_PROMPT_BLOCK_TAG } from "../agentGateway/orchestraInstructions.ts";

const PROMPT_BLOCK_TAG = /^[a-z][a-z0-9_]*$/;

/** Wraps a body in `<tag>…</tag>`. Generic so other modes can add their own blocks. */
export function wrapPromptBlock(tag: string, body: string): string {
  if (!PROMPT_BLOCK_TAG.test(tag)) {
    throw new Error(`Invalid prompt block tag: ${tag}`);
  }
  return `<${tag}>\n${body}\n</${tag}>`;
}

// ORQ-34: Orchestra decides whether to delegate, TrapFast limits how much, so the
// orchestrator block always precedes the TrapFast blocks. Only the block the
// reactor builds matches (fixed tag and first line), wherever wrappers such as
// the plan-mode prefix or the effort prefix put it.
const LEADING_ORCHESTRA_BLOCK = new RegExp(
  `<${ORCHESTRA_PROMPT_BLOCK_TAG}>\\nOrchestra mode: you orchestrate;[\\s\\S]*?\\n</${ORCHESTRA_PROMPT_BLOCK_TAG}>`,
);

function liftLeadingBlocks(text: string): { readonly leading: string[]; readonly rest: string } {
  const match = LEADING_ORCHESTRA_BLOCK.exec(text);
  if (!match) return { leading: [], rest: text };
  let before = text.slice(0, match.index);
  let after = text.slice(match.index + match[0].length);
  if (after.startsWith("\n\n")) after = after.slice(2);
  else if (before.endsWith("\n\n")) before = before.slice(0, -2);
  return { leading: [match[0]], rest: before + after };
}

/**
 * Prepends each block the text does not already contain, keeping block order.
 * An Orchestra orchestrator block in the text moves ahead of the added blocks.
 */
export function withPromptBlocks(input: {
  readonly text: string;
  readonly blocks: ReadonlyArray<string>;
}): string {
  const missing = [...new Set(input.blocks)].filter(
    (block) => block.length > 0 && !input.text.includes(block),
  );
  if (missing.length === 0) return input.text;
  const { leading, rest } = liftLeadingBlocks(input.text);
  return [...leading, ...missing, ...(rest.length > 0 ? [rest] : [])].join("\n\n");
}

/**
 * Removes every `<tag>…</tag>` block that starts a line, with the blank line that
 * `withPromptBlocks` put after it. The rest of the text is returned unchanged.
 */
export function stripPromptBlocks(text: string, tag: string): string {
  if (!PROMPT_BLOCK_TAG.test(tag)) {
    throw new Error(`Invalid prompt block tag: ${tag}`);
  }
  if (!text.includes(`<${tag}>`)) return text;
  return text.replace(
    new RegExp(`(?<=^|\\n)<${tag}>\\n[\\s\\S]*?\\n</${tag}>(?:\\n\\n|$)`, "g"),
    "",
  );
}

export const TRAPFAST_PROMPT_BLOCK_TAG = "synara_trapfast";

/** Removes TrapFast blocks so they never reach a fork or an imported transcript. */
export function stripTrapFastBlocks(text: string): string {
  return stripPromptBlocks(text, TRAPFAST_PROMPT_BLOCK_TAG);
}

const MAIN_HEAD = `TrapFast mode is on. Plan, debug or goal instructions and host policy in this turn take precedence over this block.`;
// Gateway host policy already asks for batched reads, so this line is only sent without a gateway.
const MAIN_BATCH_LINE = `- Batch independent reads and searches; run writes and commands in sequence.`;
const MAIN_BEFORE_WAIT = `- Re-read a file only after you edit it or when it may have changed.
- Outside plan mode, plan only multi-file or ambiguous work, in a few steps, each with a check.
- Ask one question only when the answer changes the result; otherwise state your assumption.
- Per change: run only the cheapest check that proves it: the touched test files, format and lint on the changed files, a type check of the touched package. No build, full suite or watch mode.
- Final pass, once on the final tree: the checks the user asked for plus the repository required checks. Never rerun a check that passed on an unchanged tree.
- Expensive checks (full suite, production or desktop build, browser suite, platform checks) only when the change needs them: contracts, schemas, migrations, feature gates, process or platform boundaries, build or release files, visible UI, streaming, reconnect, cancel, recovery and session code. Live provider runs only when the user asks.
- Respect an explicit user restriction on builds, tests or lint: do not run that check and list it as notRun.`;
const MAIN_WAIT_WITH_WAKE = `- Never poll or sleep. When work waits on another thread, end your turn; the completion wake resumes you.`;
const MAIN_WAIT_WITHOUT_WAKE = `- Never poll or sleep. Work still pending when you finish is not done: say so.`;
const MAIN_AFTER_WAIT = `- After two failed attempts at one step, quote the exact error and ask the user or report a blocker.
- Spawn a subagent only for independent work, large output, or when the user asks. Keep at most two running.
- Stop when the final pass is green on the final tree and no blocker is open.
- Report: outcome, files changed, each check as ran, failed, notRun or skippedOptional (reason for the last two), blockers. Only checks run on the final tree count as verified.`;

/** (a) Main agent, with a gateway completion wake. */
export const TRAPFAST_MAIN_WITH_WAKE_BLOCK = wrapPromptBlock(
  TRAPFAST_PROMPT_BLOCK_TAG,
  [MAIN_HEAD, MAIN_BEFORE_WAIT, MAIN_WAIT_WITH_WAKE, MAIN_AFTER_WAIT].join("\n"),
);

/** (a) Main agent, without a gateway. */
export const TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK = wrapPromptBlock(
  TRAPFAST_PROMPT_BLOCK_TAG,
  [MAIN_HEAD, MAIN_BATCH_LINE, MAIN_BEFORE_WAIT, MAIN_WAIT_WITHOUT_WAKE, MAIN_AFTER_WAIT].join(
    "\n",
  ),
);

/** (b) Worker subagent, once per subagent run. */
export const TRAPFAST_WORKER_BLOCK = wrapPromptBlock(
  TRAPFAST_PROMPT_BLOCK_TAG,
  `You are a worker subagent. Do the assigned piece; do not start other agents.
- Work only from your brief. Re-read a file only after you edit it or when another worker may have changed it.
- Do not poll, sleep or wait on other work. Finish and return.
- Run only the per-change checks your brief names, on your files. No build, full suite or watch mode; the coordinator runs the final pass.
- If the same step fails twice, stop and return the exact error.
- Return at most 2,000 characters. The first 400 must give the result, the checks not run and the blockers. Then: changed files as path:line, and each check as ran, failed, notRun or skippedOptional.`,
);

/** (c) Coordinator addition. */
export const TRAPFAST_COORDINATOR_BLOCK = wrapPromptBlock(
  TRAPFAST_PROMPT_BLOCK_TAG,
  `TrapFast addition for the coordinator:
- Use the context already given in this turn. Within this dispatch, re-read instructions, memory or decisions only if they changed.
- Brief each worker with: goal, entry files, its per-change checks, and the return format (result in the first 400 characters, at most 2,000 in total). Do not paste thread history.
- Run at most two workers at once. Do not poll threads. When a completion wake is available, end the dispatch turn; otherwise list pending work as not done.
- Run the final pass once on the integrated tree: after the last worker returns, or before another worker edits a file an earlier worker changed. Add expensive checks only for the change classes that need them.
- Keep the existing confirmation rules for creating threads, spending quota or external actions.`,
);

/** (d) Per-turn reminder. */
export const TRAPFAST_REMINDER_BLOCK = wrapPromptBlock(
  TRAPFAST_PROMPT_BLOCK_TAG,
  `TrapFast on: cheapest check per change, one final pass on the final tree, expensive checks only when the change needs them, no polling, report every check not run.`,
);

/** (e) Sent once when the mode is turned off. */
export const TRAPFAST_OFF_BLOCK = wrapPromptBlock(
  TRAPFAST_PROMPT_BLOCK_TAG,
  `TrapFast mode is now off. Earlier TrapFast instructions no longer apply.`,
);

/** (a) builder: the wake variant only when gateway control is available. */
export function trapFastMainBlock(input: { readonly gatewayControlAvailable: boolean }): string {
  return input.gatewayControlAvailable
    ? TRAPFAST_MAIN_WITH_WAKE_BLOCK
    : TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK;
}

/** UTF-8 sizes of each wrapped block, for prompt budgets. */
export const TRAPFAST_BLOCK_BYTES = {
  mainWithWake: Buffer.byteLength(TRAPFAST_MAIN_WITH_WAKE_BLOCK),
  mainWithoutWake: Buffer.byteLength(TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK),
  worker: Buffer.byteLength(TRAPFAST_WORKER_BLOCK),
  coordinator: Buffer.byteLength(TRAPFAST_COORDINATOR_BLOCK),
  reminder: Buffer.byteLength(TRAPFAST_REMINDER_BLOCK),
  off: Buffer.byteLength(TRAPFAST_OFF_BLOCK),
} as const;
