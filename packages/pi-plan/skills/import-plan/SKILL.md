---
name: import-plan
description: Migrate existing plan documents (.plans, Cursor, Kiro, Taskmaster) into the plan tools, when asked or when work starts from them.
---

# Import plan

Convert only the files or plans the user names. If the user specifies no subset, migrate every plan in the project.

## Process

1. **Find the sources.** Look for the known locations:

    - `.plans/*.md` — `## Goal`, `## Context`, `## Notes`, and `- [ ]` tasks with `Where:`, `Blocked by:` and `Done when:` sub-bullets.
    - `.cursor/plans/*.plan.md` — YAML frontmatter with a `todos` list of `id`, `content` and `status`.
    - `.kiro/specs/*/tasks.md` — numbered checkbox tasks, each with a `_Requirements:_` reference.
    - `.taskmaster/tasks/tasks.json` — `id`, `title`, `details`, `testStrategy`, `dependencies`, `status` and `subtasks` per task.
    - `docs/plans/*.md` — plan-like markdown, including plan-mode `Plan:` numbered lists and superpowers-style `### Task N:` sections.

2. **Read a source whole.** Read every task list, checkbox, status field, note and log line before mapping. The mapping below covers the common formats; a format you have not seen gets mapped by the same rules.

3. **Skip a taken id.** If `.pi/plans/<id>.json` already exists, report the skip and convert the next source.

4. **Create one plan per source.** Use the mapping rules, call `plan` once for the shell, then call `plan_task` once per task with its `status` and `notes`.

5. **Report.** End with one table: source file, new plan id, tasks by status, and what you skipped or guessed. Leave the source files for the user to remove once the plan reads correctly.

## Mapping rules

Map each field by what it says; its position in the file does not decide.

- **Plan id.** The file name without its extension, in kebab-case; the plan title when the file name says nothing.
- **title.** The plan's title or goal.
- **goal.** The plan's goal, summary or objective, as one observable outcome plus the check that proves it.
- **detail.** The plan's context, decisions, constraints, design notes and open questions, in sections. Condense it, but keep every decision and every path.
- **notes.** A top-level Notes, log or rulings section becomes plan notes, appended with `plan_update` after the plan exists.
- **Tasks.** Each top-level actionable item becomes one task.
    - `title`: the item's text.
    - `goal`: its verification, acceptance or test step, with the command when the source names it.
    - `detail`: the item's body, sub-bullets and interfaces, with a `Where:` line citing `path:line` for each path it mentions.
    - `dependsOn`: map explicit dependencies to the new ids. For nested steps, follow the rule below.
- **Status.** Take every status from the source. A checked or completed item is `completed`. An in-progress item, or the next open one the source marks as current, is `in_progress`. A blocked item is `blocked`, with the reason or remaining blocker in its notes. An item the source dropped is `cancelled`, with the reason in its notes. Everything else is `pending`.
- **Task notes.** Execution notes and log lines go to the notes of the task they belong to.

Fold a nested step into its parent's `detail` or notes unless you can verify it independently. In that case, create a separate task with the parent in `dependsOn`.

When an item has no verification step, set its `goal` to `unverified: <what to check>`.

Translate stated dependencies after you order the tasks. Check each task's title, goal, detail and `dependsOn` before the `plan_task` calls. `plan_update` can replace them later, but every fix costs a call.
