---
name: iterative-optimization
description: Set up and run a self-directed optimization loop — revise a pipeline or dataset, train, evaluate, read the result, decide the next round. Use when the goal is to improve a measurable score over repeated rounds and the work spans more than one attempt. Do not use for a single training run, a one-off evaluation, or ordinary work that merely mentions training.
---

# Iterative Optimization

Work that repeatedly changes something, measures the effect, and decides what to change next. The Runtime records each round automatically and hands the history back at context resets and callbacks, so the loop survives a reset and a restart. What it cannot supply is which files decide the score.

## Establish the referee first

**An agent optimizing a score must preserve what produces the score.** Nothing else in this skill matters if that is wrong: a round that edits the scorer raises the number, the ledger records it faithfully, and every later comparison is against a corrupted baseline. The failure is silent — rising numbers look the same either way.

Ordinary file and shell tools can access the project directly; project writes do not need a capability grant. Establish the evaluation contract before changing the candidate:

1. **Inspect the project.** Find the scorer, the test data, how a score is produced, and how synthesis, training and evaluation are run — an eval script, a benchmark runner, a metrics file, a CI target. Read enough to state concretely what you found.
2. **Clarify material uncertainty.** If the evaluation boundary or permitted changes are unclear, use `askhuman` with the concrete evidence you found. Preserve scoring code and test data during optimization; do not change the measurement to inflate a result. This is an integrity requirement, not a filesystem access restriction.
3. **Authorize long-running work separately.** If jobs will run for minutes or hours and `longRunning` is not already granted, ask the user about the resource-consuming work, then record their actual agreement with `grant_capabilities(longRunning=true, reason=...)`. Do not invent consent. Ordinary reads, edits, writes and short commands need no such grant.

If evaluation paths cannot be confirmed, state that limitation once and avoid claiming trustworthy improvement until the comparison is verified. Reading evaluation code is legitimate and often necessary.

## Running a round

Establish a baseline before changing anything: one measurement of the current state. Without it there is nothing for later rounds to be compared against.

Each round changes **one** thing. Two simultaneous changes and a moved number produce no knowledge of which change moved it — an expensive round that teaches nothing.

- **Write metrics to a private file.** Each Subagent writes its measured result to `deliverables/metrics.json`: a flat JSON object of metric names to numbers, optionally with a `variant` key naming the dataset version, checkpoint or commit. `deliverables/` is a private alias in the built-in Subagent file tools, not a directory in the shared project. Shell commands and Main's native tools do not resolve that alias: use the actual absolute path to that Agent's private deliverables directory instead. Never write shared project `metrics.json`; multiple Agents would overwrite one another and Runtime would miss the result. The Runtime reads the private metrics file. Preserve per-candidate measurements separately before replacing the current result. Numbers relayed through a summary are a report of a measurement, not the measurement.
- **Supervise long work instead of waiting on it.** With `longRunning` granted, start training and large synthesis with `start_job`, then use `check_job` to assess progress when needed. Completion is delivered automatically; do not poll in a loop. A job still writing output is working; one silent far longer than its normal rhythm is probably wedged — `check_job` reports how long it has run and how long since the log grew, and judging that is your call. Use `kill_job` when a job is stuck, has clearly failed, or is no longer worth its cost, then record what happened and move on. Do not let a wedged job consume the whole budget, and do not kill a slow job that is still making progress.
- **Let failures be results.** A diverged run or a pipeline that errored on new data is evidence about the search space, not a fault to repeat. With `longRunning` granted, delegations are not retried automatically for this reason. Record what happened and use it.

## Deciding the next round

The recorded rounds arrive on their own — after a measured callback and after a context reset — as a metric series with each round's variant and parent. Read the trend rather than the last number: a rise that is flattening, a change that helped once and not again, a direction that has stopped paying are all decisions, and they are yours to make. The record states what happened and never what to do next.

Keep the _judgment_ in `agents/main/context/memory.md`: the current hypothesis, directions ruled out and why, constraints discovered along the way. The per-round numbers are already recorded; copying them into memory duplicates the record and eventually contradicts it.

Stop and tell the user when the goal is met, when several rounds in a row produce no movement, or when continuing would cost significantly more than what has been spent. Spending the remaining budget is not a reason to keep going.

## Reporting

Report the trajectory, not just the final number: the baseline, what each round changed, where the score went, and what was ruled out. A round that failed to improve is a result and belongs in the report.

State plainly which numbers came from a metrics file and which did not. If evaluation paths were never confirmed, say so in the final report as well — a reader cannot tell from the numbers alone.
