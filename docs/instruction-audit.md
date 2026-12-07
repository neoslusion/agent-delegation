# Instruction audit and ablation

The pre-registered rule selected **C** for repository maintenance. Each trial implemented the same notification batch limit against the normal runner and isolated state. Claude Sonnet 5.5 was the worker and GPT-6 Astra graded anonymized diffs and runtime outputs. [Protocol](instruction-ablation-protocol.md)

| Condition | Scores / 10 | Median | Median input tokens | Median wall time |
| --- | --- | ---: | ---: | ---: |
| A — Full | 10, 10, 10 | 10 | 183,298 | 209.9 s |
| B — Domain | 10, 10, 10 | 10 | 152,512 | 265.8 s |
| C — Minimal | 10, 10, 10 | 10 | 48,101 | 255.5 s |

All nine exit codes were zero. Token counts sum the reported regular, cache-creation and cache-read input tokens across each session. They measure cumulative model input. Initial prompt size was not inferred from these totals. The full and domain sets consumed more median input without adding points. A took less median time than C in this run, B took longer. Windows shell and test waits varied. Timing and token attribution are descriptive for this small sample.

| Trial | Probes | Integration | Regression | Input | Output | Elapsed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A1 | 8/8 | 1/1 | 1/1 | 223827 | 4913 | 70.8 s |
| A2 | 8/8 | 1/1 | 1/1 | 183298 | 5394 | 209.9 s |
| A3 | 8/8 | 1/1 | 1/1 | 170198 | 3891 | 284.5 s |
| B1 | 8/8 | 1/1 | 1/1 | 311223 | 5930 | 312.3 s |
| B2 | 8/8 | 1/1 | 1/1 | 48730 | 256 | 265.8 s |
| B3 | 8/8 | 1/1 | 1/1 | 152512 | 4873 | 208.8 s |
| C1 | 8/8 | 1/1 | 1/1 | 149338 | 3704 | 221.7 s |
| C2 | 8/8 | 1/1 | 1/1 | 48101 | 354 | 261.3 s |
| C3 | 8/8 | 1/1 | 1/1 | 47968 | 241 | 255.5 s |

## Access and leakage

README was opened by A2 and provider coordination by B1. B1 also amended the latter. The access table distinguishes file opens from search output or a path surfaced through a link. No skill body or reference received a direct read. A received five skill descriptions at startup, B received four paths, and C received one common instruction. All scored Claude sessions reported zero active skills and MCP servers. The explicit catalog simulated discovery in A. A host invoking installed skills is a separate workflow.

Each trial was archived from a matching text-only commit tree, rebuilt with a private single-commit Git history, and verified clean before model launch. Shell access was audited from tool inputs and outputs. C2 read its own background test log, and some trials used the OS temporary directory for their own scripts and outputs. The transcripts showed no cross-condition reads or unexpected host skills or tools. File access was observed through the transcripts. Release history stayed available in all three conditions and surfaced in search results. The graded CLI paths ran directly in Node without installing local dependencies.

Preregistered at 2026-12-06T05:16:11.074Z. Protocol SHA-256 128a42e8a8768448d95fecbf153bab8da4f93a319b8f77e298e4825d0aa84ec2. Snapshot commits A 0e6fcf4ad1807540b51cbf62799edd8c8a347485, B fb44c48cae45a0aa0e204eb0b8ad9e0bf686d582, C 15015f468adefa66c9140795bb6cbec4d912bea9. These identifiers, trial labels, process logs, and worker summaries were kept from the judge.

## Enforcement and pruning

- CI now validates slash command frontmatter, dispatch targets and required Agent access, skill entry points and references, local documentation links, and the example configuration through the runtime loader. It caught an invalid phased-plan agent name and missing Agent access on rescue.
- The packaged E2E checks repeated reads, the delivery cap, parent scoping, worker hook suppression, acknowledgment boundaries, and the ACP handoff. Existing review schemas now supply the fields previously repeated in runtime prompts.
- Git normalizes Markdown and JavaScript line endings. Several trial diffs contained Windows line-ending churn across unrelated lines.
- Four legacy skills, four delegate reference files, and two overlapping documentation pages were removed. Existing baseline text went from 182,805 to 70,507 bytes before counting this report and the preregistration. The skill surfaces went from 47,986 to 1,746 bytes. The repository starts with no added root instruction.
- The installed delegate skill remains a shortened product entry point referenced by generated project instructions. In a separate live Claude smoke test, an explicit request dispatched a fixture worker over MCP and retrieved `PONG` through `task_wait`. The opt-in background wake test reached dispatch and failed because Claude did not start the returned command in the background. Two ordinary-prompt smoke tests passed their acceptance commands and failed the evaluator's expected-delegation criterion because Claude implemented the two tiny tasks directly. These smoke checks had no full-skill control. The scorecard covers the nine pre-registered maintenance trials.

The notification feature served as the experiment's test assignment. The production change adds coverage for the existing notification contract.

## File inventory

R denotes a code/type restatement. E denotes a mechanically enforceable claim. J denotes a judgment, human operating instruction, or historical observation. Counts are a first-pass grouping by contiguous claim, including compound blocks. The audit retains quoted claim excerpts separately as local evidence rather than putting deleted text back into the repository. A dash in the opened column means there was no confirmed content read. Search output may be a matching line or a filename surfaced by a link.

| Baseline file | Before bytes | After bytes | R / E / J blocks | Opened | Surfaced in search |
| --- | ---: | ---: | ---: | --- | --- |
| CHANGELOG.md | 22822 | 22822 | 0 / 0 / 96 | — | A3, B1, B2, B3, C1, C2, C3 |
| README.md | 8622 | 7514 | 19 / 4 / 22 | A2 | A2 |
| agents/agy-plan-phase.md | 1603 | 1562 | 0 / 7 / 13 | — | — |
| agents/agy-rescue.md | 2622 | 2581 | 0 / 10 / 13 | — | — |
| agents/agy-task.md | 1854 | 1813 | 0 / 9 / 11 | — | — |
| commands/adversarial-review.md | 1041 | 897 | 0 / 7 / 8 | — | — |
| commands/cancel.md | 360 | 270 | 0 / 5 / 2 | — | — |
| commands/execute-plan.md | 1163 | 1019 | 0 / 9 / 8 | — | — |
| commands/phased-plan.md | 2576 | 2580 | 0 / 11 / 20 | — | — |
| commands/rescue.md | 1604 | 1466 | 0 / 8 / 10 | — | — |
| commands/result.md | 562 | 310 | 0 / 5 / 3 | — | — |
| commands/review.md | 981 | 837 | 0 / 7 / 8 | — | — |
| commands/setup.md | 1378 | 1378 | 0 / 6 / 11 | — | — |
| commands/status.md | 566 | 342 | 0 / 5 / 3 | — | — |
| commands/task.md | 1360 | 1056 | 0 / 9 / 9 | — | — |
| commands/transfer.md | 626 | 329 | 0 / 5 / 2 | — | — |
| docs/acp-workers.md | 2206 | 2206 | 5 / 1 / 6 | — | — |
| docs/antigravity-acp-setup.md | 4905 | 839 | 3 / 2 / 12 | — | — |
| docs/configuration.md | 14826 | 2279 | 30 / 18 / 12 | — | A2 |
| docs/legacy-agy.md | 6114 | 764 | 31 / 8 / 16 | — | A2, A3 |
| docs/orchestration-validation.md | 7290 | deleted | 9 / 1 / 10 | — | A2, A3 |
| docs/provider-compatibility.md | 7064 | 1021 | 16 / 12 / 12 | — | A2 |
| docs/provider-coordination.md | 8776 | deleted | 12 / 6 / 10 | B1 | A2, A3, B1, B2, B3 |
| docs/security.md | 6137 | 6137 | 13 / 3 / 17 | — | — |
| docs/supervisor.md | 3581 | 878 | 8 / 8 / 3 | — | — |
| docs/task-management.md | 9621 | 1453 | 6 / 4 / 17 | — | — |
| docs/terminal-workflow.md | 8551 | 1224 | 2 / 7 / 9 | — | A3, B1, B2, B3 |
| plugins/agent-delegation/commands/models-ask.md | 2851 | 2851 | 0 / 5 / 15 | — | — |
| plugins/agent-delegation/skills/delegate/SKILL.md | 7179 | 1746 | 10 / 2 / 7 | — | — |
| plugins/agent-delegation/skills/delegate/references/cli.md | 6447 | deleted | 15 / 0 / 3 | — | A3 |
| plugins/agent-delegation/skills/delegate/references/configuration.md | 4441 | deleted | 16 / 0 / 2 | — | — |
| plugins/agent-delegation/skills/delegate/references/coordination.md | 4106 | deleted | 7 / 0 / 1 | — | A3 |
| plugins/agent-delegation/skills/delegate/references/native.md | 1702 | deleted | 3 / 0 / 2 | — | — |
| prompts/adversarial-review.md | 953 | 541 | 0 / 2 / 9 | — | — |
| prompts/plan-execution.md | 562 | 562 | 0 / 0 / 8 | — | — |
| prompts/review.md | 885 | 473 | 0 / 2 / 8 | — | — |
| prompts/stop-review-gate.md | 757 | 757 | 0 / 2 / 7 | — | — |
| skills/agy-cli-runtime/SKILL.md | 2195 | deleted | 16 / 4 / 1 | — | — |
| skills/agy-phased-orchestration/SKILL.md | 6377 | deleted | 63 / 1 / 14 | — | — |
| skills/agy-prompting/SKILL.md | 2418 | deleted | 17 / 4 / 6 | — | — |
| skills/agy-prompting/references/agy-prompt-antipatterns.md | 2511 | deleted | 23 / 0 / 2 | — | — |
| skills/agy-prompting/references/agy-prompt-recipes.md | 4272 | deleted | 6 / 0 / 3 | — | — |
| skills/agy-prompting/references/prompt-blocks.md | 4925 | deleted | 27 / 0 / 3 | — | — |
| skills/agy-result-handling/SKILL.md | 1413 | deleted | 11 / 4 / 1 | — | — |

There was no repository AGENTS.md, CLAUDE.md, Cursor rule, or tracked harness rule at baseline. Machine-wide instructions and ignored generated copies were excluded. The unchanged release history is included in the inventory.
