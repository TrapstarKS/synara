# Token use in long conversations and bots

## What is preserved

Synara keeps the visible conversation and provider-native continuation separately. A native
Claude resume restores its active conversation; it is not a new model with durable memory.
Every model request still carries the active history. Cache reads reduce processing cost,
but remain input tokens and are not a percentage of a subscription's allowance.

An in-place switch between Claude accounts transfers the stopped native transcript and
its auxiliary files, then resumes that native session. It does not also send a textual
`thread_context` copy. The source account's cache observation is discarded because it
cannot prove warmth for the destination account. No setting can transfer an expired
server-side cache or guarantee sharing between accounts.

## Local audit, November 15, 2026

The existing `scripts/claude-cache-report.ts` analyzer was run read-only on two recent
Synara-owned native Claude transcripts with usage records. It deduplicates API message
IDs and exports counters, not conversation text. This small sample is not a CLI-versus-
Synara benchmark and does not identify the user's Windows account-switch scenario.

| Sample | Requests | Input served from cache | Largest prompt |
| ------ | -------: | ----------------------: | -------------: |
| A      |       24 |                   89.2% | 155,965 tokens |
| B      |       82 |                   95.4% | 165,959 tokens |

Both recorded one compaction. Cache-miss diagnostics did not give a specific cause.
The evidence supports large repeated input with working caching, not a claim that
Synara always misses the cache. Tool output sizes are not token counts and can include
provider-side trimming, so they should not be used to estimate billing.

## Long-idle audit, November 17, 2026

An expanded read-only sample covered 18 native transcripts and 34,057 main-conversation
requests. It includes both terminal and Synara sessions and different workloads; it
is not an A/B comparison of the two clients. The report groups the first request after
an observed user prompt by time since the previous response's final block. It excludes
tool-loop requests without a new user prompt, synthetic errors and child requests.

| Observed idle gap | Prompted requests | Input served from cache | Median reprocessed input |
| ----------------- | ----------------: | ----------------------: | -----------------------: |
| Under 5 minutes   |               702 |                   98.3% |             1,168 tokens |
| 5 to 60 minutes   |               229 |                   93.6% |             1,355 tokens |
| 1 to 24 hours     |               102 |                    9.8% |           107,201 tokens |
| At least 24 hours |                 2 |                   13.1% |            94,774 tokens |

Reprocessed input is uncached input plus cache writes. The last group is too small
for a general conclusion. These are token counters, not billing or quota percentages.
An earlier exploratory grouping used gaps between assistant responses; the table
above uses actual observed user prompts so a long-running task is not called idle.

The pattern is consistent with cache expiry: a large context is inexpensive to reuse
while active but expensive to rebuild after an hour. A ten-minute process shutdown
does not itself imply a cache miss, and keeping the process alive does not refresh
the provider's cache. Native resume and cross-account transcript transfer already
retain history without adding a second textual transcript. Increasing process lifetime
or sending periodic model requests solely to keep caches warm is not a demonstrated
saving. The latter would spend tokens while the user is away.

### Code Mode and available controls

The [official Code Mode requirements](https://code.claude.com/docs/en/code-mode#requirements)
exclude `-p` and the Agent SDK, including on the locally inspected Claude Code 2.1.326.
Setting `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` is not a working Synara provider toggle.
Code Mode sessions also require Code Mode to resume and cannot move into an SDK host.
Do not expose a switch that implies otherwise or rewrite the session to bypass this
restriction. Revisit when Anthropic explicitly supports the SDK protocol.

The [cache controls](https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself)
support five minutes or one hour, not days. Included subscription usage already uses
one hour for the main conversation. `promptCacheTtl: "1h"` in the account's native
settings can help API/usage-credit sessions with shorter breaks, but writes cost more
and it cannot help a multi-hour gap. Keep automatic selection unless that tradeoff
matches a measured workload. Subagent TTL is independent.

The [native idle-compaction feature](https://code.claude.com/docs/en/settings-reference#idlecompaction)
does not run in Agent SDK sessions. Compaction after cache expiry still reads the
old context once. Before a known long break, the existing **Compact now** action can
trade detailed active history for a summary while the prefix is warm; it is not free
and should follow a completed subtask. No new automatic 100k threshold, idle timer,
background summary request or blanket truncation is introduced by this audit.

A second sample of 1,675 successful Bash results already fit the 12k preview cap.
Simulating an 8k cap removed only 3.2% of those result characters; that is not a token
or end-to-end saving, and a smaller preview can require extra reads. The existing
measured 12k default and explicit native overrides remain unchanged.

## Optional cache renewal in the Claude ring

Open the context ring in a live Claude thread after a completed turn. Choose how many
hours to keep its cache warm (1–12). The deadline is measured from activation. The
Synara server that owns the thread runs the timer, so navigating away or closing
a remote client does not cancel it. The host must stay running and awake. Stopping
the provider, switching models or accounts, clearing the thread, or compaction
ends the lease. Starting another thread leaves renewal off there.

Synara uses the existing session's [side question](https://code.claude.com/docs/en/interactive-mode#side-questions-with-btw)
when its observed one-hour prefix is about five minutes from expiry and the selected
deadline still needs coverage. A foreground turn takes priority. Each refresh uses
the current model and counts toward the subscription. The native side question has
no tools and adds no messages to the main conversation. Synara checks the native
usage counters for a substantial read of the previous prompt before scheduling
another refresh. A missed window, unsupported SDK/CLI, exhausted quota or failed
check ends renewal. Five-minute caches are ineligible. The ring's foreground idle
time still measures the pause since your actual conversation.

## Changes and operating guidance

- [Batched workspace reads](workspace-execution.md) let full-access provider sessions
  search/read/filter text in one isolated MCP call and return concise evidence. The
  harness and tool description teach the API; this does not enable native Code Mode
  or keep a provider cache warm.
- Hub packets include the shared memory index once, while retaining automatic thread
  notes. No saved memory or conversation is deleted.
- Synara tool results use compact JSON, including device observation metadata. Only
  formatting whitespace is removed; nested values, message text, line breaks inside
  strings, images and pagination remain intact. This applies to new tool results,
  including those delivered to Claude; saved native transcripts are not rewritten.
- Independent scheduled checks should use standalone runs with short automation memory:
  the last checked revision, unresolved findings and useful references. Dedicated and
  heartbeat runs remain available when native conversational continuity is needed.
- A schedule still starts a model run on every occurrence. Checking Git or another event
  source without a model first requires an actual deterministic trigger; instructions
  telling an agent to do nothing do not make that agent call free.
- Keep independent investigations in worker threads and return concise findings to the
  coordinator. Read older details only when relevant. Do not repeatedly paste full files,
  logs or transcripts into the coordinator.
- Synara does not add cache-warming inference, change account selection, alter the chosen
  model, or lower the user's compaction setting for this feature. The existing Auto,
  200k and 1M choices are unchanged.

No percentage saving has been measured for these changes. Compare equivalent workloads
on the same account, model, settings, runtime version and tools before attributing a cost
difference to Synara. Actual subscription accounting is owned by the provider.

See [Claude caching](https://code.claude.com/docs/en/prompt-caching),
[Claude Code costs](https://code.claude.com/docs/en/costs), and
[Synara cache recovery](claude-cache-recovery.md).
