---
name: prepare-plan
description: Turn a request into a plan of independently verifiable tasks; use before implementing multi-step work.
---

# Prepare plan

## Process

1. **Orient.** Read the code the change touches, its callers, its tests and the repo instructions. When other agents explore for you, ask each for a report with `path:line` evidence: current behaviour, seams, callers, tests and checks. Every fact, `path:line` and command in the plan comes from code you or a helper read, not from memory. Stop when you can name the behaviour to change, the seam it goes through, and the check that proves it.

2. **Resolve decisions.** Find facts in the code and docs rather than asking. Ask the user only for a decision that changes the plan. Settle a blocking choice before the plan exists and record it in the plan `detail`.

3. **Write the plan goal and detail.** Use [Writing a goal](#writing-a-goal) to define the final check. Follow the `plan` tool's section list for `detail`. Cite the code that supports each claim about current behaviour.

4. **Write the tasks.** Prefer existing code and the smallest change that meets the goal. Split the work into tasks that are independently verifiable and leave the repo working. For a feature, slice by behaviour rather than by layer: "create with status and notes", not "add schema", then "add handler". For a wide mechanical refactor, plan expand, migrate, contract.

    `plan_get` returns the requested task without the plan detail or chat history. Include the decisions and constraints the executor needs in that task. Add a `Where:` line citing `path:line` for each affected file. For a new file, name the path and cite the existing code it connects to.

    Add `dependsOn` only for a real dependency on tasks already added; tasks without one may run at the same time, in parallel agents, so keep their files disjoint.

5. **Self-check.** Match each requirement to a task and each task to a check. Replace vague steps like "handle edge cases" with the specific behaviour and how to verify it. Check that tasks agree on paths and interfaces and leave no design decisions to the executor. State what the final check would show before and after the change.

6. **Create the plan.** Send `plan` followed by the `plan_task` calls in execution order. Use `plan_list` with the plan id if you need to look up assigned task ids.

7. **Review the design.** For a non-trivial plan, ask a reviewer to check the design before approval. Apply accepted findings and record rejected ones with reasons in `detail`. Once every finding is accounted for, add a plan note recording the review.

8. **Hand off to a fresh session.** Report the plan id, task count and any open decisions, then seek the user's approval. Once approved, record plan-wide decisions in the plan `detail` or notes. Put decisions needed to execute a specific task in that task's `detail`. Tell the user to run `/plan run <id>` and wait for that fresh session before starting implementation.

## Writing a goal

The plan `goal` and a task `goal` mean the same thing: the observable outcome plus the check that proves it, for example:

- `npm test -- packages/x: 42 passed`
- `curl localhost:8080/health returns 200 with {"ok":true}`
- `open the settings page and press Save: the toast reads Saved`

A passing check is evidence for completion. If the check is still pending, name it without claiming it passed.

For manual or visual work, describe the observation and how to reproduce it. When no check exists yet, write the one to run: `unverified: confirm X with Y`.
