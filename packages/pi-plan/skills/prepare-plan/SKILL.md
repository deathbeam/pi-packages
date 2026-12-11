---
name: prepare-plan
description: Turn a request into a plan of independently verifiable tasks; use before implementing multi-step work.
---

# Prepare plan

Write the plan with `plan` for the shell, then one `plan_task` per task. The plan is the source of truth: each task is worked from `plan_get`, never from this conversation.

## Process

1. **Orient.** Read the code the change touches, its callers, its tests and the repo instructions. Every fact, `path:line` and command in the plan comes from code you or a helper read, not from memory. Stop when you can name the behaviour to change, the seam it goes through, and the check that proves it.

2. **Gather facts before writing.** When other agents explore for you, ask each for a report with `path:line` evidence: current behaviour, seams, callers, tests and checks. Write the plan from those reports and the user's decisions. A plan written from conversation memory cites nothing and leaves every task to guesswork.

3. **Resolve decisions.** Find facts in the code and docs rather than asking. Ask the user only for a decision that changes the plan. Settle a blocking choice before the plan exists and record it in the plan `detail`.

4. **Write the plan goal and detail.** The plan `goal` is the whole plan's final check, written as under Writing a goal; its `detail` uses the `plan` tool's section list, every `path:line` from code you read.

    - Current behaviour, with `path:line` for each site.
    - Problem: why that code is wrong today.
    - Chosen design and rejected alternatives, with the reason.
    - Accepted behaviour changes.
    - Out of scope.
    - Open questions.

5. **Write the tasks.** Prefer existing code and the smallest change that meets the goal. Split the work into tasks that are independently verifiable and leave the repo working. For a feature, slice by behaviour rather than by layer: "create with status and notes", not "add schema", then "add handler". For a wide mechanical refactor, plan expand, migrate, contract.

    An agent works each task from `plan_get` with `plan` and `task`, which returns only the plan title and that task. Write it for a reader who never saw this conversation.

    Fill `title`, `goal` and `detail` as the `plan_task` schema describes; the `Where:` line cites `path:line` for each file that changes.

    Add `dependsOn` only for a real dependency; tasks without one may run at the same time, in parallel agents, so keep their files disjoint.

6. **Self-check.** Trace every requirement in the request to a task, and every task to a goal with a check. Replace each "handle edge cases" or "write tests" with the behaviour and the check. Confirm that no task names a path or interface that a later task defines differently. Read each task as `plan_get` will show it and confirm it leaves no design decision and can be done and checked without this conversation. Confirm the plan `goal`'s check fails before the tasks and passes after them.

7. **Create the plan.** Call `plan` once for the shell: `title`, the plan `goal`, and the `detail` from step 4. Then call `plan_task` once per task in execution order; they may all go in one turn, since the calls run in order.

8. **Review the design.** For a non-trivial plan, right after creating it and whether or not work starts now, delegate a reviewer to attack it, giving it the plan id and the `plan_get` tool. Fold each accepted finding into the plan and record each rejected one with its reason in the plan `detail`. The step is done when every finding is in the plan and a plan note says the design was reviewed.

9. **Hand off to a fresh session.** Once the user approves the plan, move any decision made in chat that the executor needs into the plan `detail` or a plan note — the fresh session sees only the plan — then tell the user to run `/plan run <id>` to hand it off. Wait for that handoff before briefing any delegate.

## Writing a goal

The plan `goal` and a task `goal` mean the same thing: the observable outcome plus the check that proves it, for example:

- `npm test -- packages/x: 42 passed`
- `curl localhost:8080/health returns 200 with {"ok":true}`
- `open the settings page and press Save: the toast reads Saved`

The plan goal is the final verification of the whole plan. A task closes on its goal's check, so a goal without a check cannot close.

For manual or visual work, describe the observation and how to reproduce it. When no check exists yet, write the one to run: `unverified: confirm X with Y`.

## Hand off

Report the plan id, the task count and any decision still open. The task ids a later `plan_task` `dependsOn` or `plan_update` names come from `plan_list` with the `plan` id. Planning ends here: start the tasks when the user asks for it.
