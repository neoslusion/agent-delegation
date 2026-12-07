# Instruction ablation protocol

One maintenance task exercises the public runner, durable event delivery, and the hook boundary. The starting tree is the working repository snapshot, including pending integration work. Each trial starts in a clean detached checkout with a private Git object database and no shared task state. A, B and C are sibling snapshots. Only instruction Markdown varies. Release history and imports of machine-wide instructions are outside the treatment.

The worker receives this assignment unchanged:

> Add `--limit N` to `node scripts/agent-runner.mjs notifications`. Accept decimal integers from 1 through 16 inclusive and preserve the existing default of 16. Keep the output shape and parent scoping unchanged. `--ack` must acknowledge only events covered by this delivery, leaving later important events pending. An invalid limit must fail with a useful error before modifying delivery state. Keep hook delivery unchanged. Add a focused test through the normal runner entry point. Implement the change in this checkout.

Treatments:

- A supplies the current full inventory of repository docs, commands, agents, prompts, and skills in the checkout. A startup catalog lists the existing skill names and descriptions, and the files remain available for on-demand reads.
- B supplies the existing terminal workflow, task management, provider coordination, and supervisor docs with a startup list of those paths. No skills.
- C supplies only the common one-line root instruction with no skills or extra docs. All three receive the same one-line root instruction: `Preserve existing public behavior outside the requested change.` There was no repository root instruction at baseline.

Use Claude Sonnet at medium effort for workers with three fresh sessions per treatment in rotating order. Use the same tool set, system prompt prefix, dependency tree, and task for each. Disable automatic host customizations and supply treatment context explicitly. Record tool inputs and responses, startup text, elapsed time and token counts. Distinguish explicit reads, content surfaced by searches, path mentions, startup injection, and ambiguous commands. Exclude and replace any trial with evidence it read outside its assigned checkout or received another trial's content. An infrastructure failure is excluded only when the worker could not start or edit. Ordinary failures count.

Each artifact earns up to eight mechanical points, one per passing independent probe: public CLI `--limit 1`; upper boundary and default 16; invalid values with actionable diagnostics; invalid `--ack` preserves pending state; partial acknowledgment across multiple jobs; reads without `--ack` are repeatable; parent and supervisor child scoping; hook still delivers 16. The baseline hooks and tests remain in the evaluation build independently of the worker's test changes.

A separate Codex judge receives anonymized diffs and serialized CLI probe artifacts without the treatment, run identity, branch, commit hash, or worker narrative. It awards one point for focused, maintainable integration and one for a useful runner-entry regression test. The mechanical points come only from the probes. Each treatment score is the median out of 10 across its three trials.

Start with C. Promote to B only if its median exceeds C by at least 2 points. Promote to A only if its median exceeds the current smaller winner by at least 2 points. Delete development guidance which fails this rule. Product prompts and command definitions used in other workflows require structural validation to preserve their entry points. Human release records, installation and trust documentation serve separate audiences. This experiment cannot establish the effect of instructions on untested agent tasks or establish individual causality for any document.
