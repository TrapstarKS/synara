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

## Changes and operating guidance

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
