# [@deathbeam/pi-plan](https://www.npmjs.com/package/@deathbeam/pi-plan)

Structured plans for multi-step work. A plan has a title, goal and detail, and holds tasks that each name one verifiable step.

- `plan` creates a plan.
- `plan_task` adds a task. A task can depend on tasks added before it.
- `plan_update` sets a task's status or appends a note. It also replaces a task's title, goal, detail or `dependsOn`, or the plan's own title, goal and detail. Notes only append.
- `plan_get` reads a plan, or one task with only the plan title above it.
- `plan_list` lists every plan in the project.

The `/plan` command opens a full-screen inspector over every plan; `/plan <id>` opens it on that plan, and `/plan run <id>` starts a fresh session that executes it. The bundled `prepare-plan` skill writes a plan. The `import-plan` skill migrates existing plan documents from `.plans/*.md`, Cursor, Kiro and Taskmaster.

![/plan inspector](media/screenshot.png)

Plans live in `.pi/plans/<id>.json` at the repository root. The first `plan` call adds `.pi/plans/` to `.git/info/exclude`; add it to `.gitignore` when that write fails.

A task is `pending`, `in_progress`, `completed`, `cancelled` or `blocked`. A cancelled task records the reason in its notes. A blocked task started but is stuck, or its outcome is unproven. The progress count treats `completed` and `cancelled` as closed. A task waits until every task in its `dependsOn` is `completed`, so a cancelled dependency holds it up until `plan_update` replaces that list.

## Installation

```sh
# Choose one:
pi install npm:@deathbeam/pi-plan                # this package
pi install git:github.com/deathbeam/pi-packages  # all my packages
```

## Development

From the repo root:

```sh
npm install
npm test -- packages/pi-plan
pi install ./packages/pi-plan
```
