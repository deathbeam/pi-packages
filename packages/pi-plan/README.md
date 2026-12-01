# [@deathbeam/pi-plan](https://www.npmjs.com/package/@deathbeam/pi-plan)

Structured plans: five `plan*` tools (`plan`, `plan_task`, `plan_update`, `plan_get`, `plan_list`) and a full-screen `/plan` picker over every plan in the project.
The bundled `prepare-plan` skill writes a plan, and `import-plan` migrates existing plan documents (`.plans/*.md`, Cursor, Kiro, Taskmaster).

![/plan inspector](media/screenshot.png)

Plans live in `.pi/plans/<id>.json` at the repository root. Add `.pi/plans/` to `.gitignore` if the first `plan` call cannot write it to `.git/info/exclude`.

A task is `pending`, `in_progress`, `completed`, `cancelled` (dropped, with the reason in its notes) or `blocked` (started but stuck, or its outcome unproven). `completed` and `cancelled` both count as closed in the progress count, and a task waiting on a `cancelled` dependency stays blocked until the plan cancels or rewrites it.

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
