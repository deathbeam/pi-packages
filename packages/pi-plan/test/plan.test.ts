import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, it } from "vitest";
import { PlansScreen } from "../src/inspector.ts";
import { listPlans, nextTask, planCount, planOverview, planStatus, type Plan, type PlanTask } from "../src/store.ts";
import { call, create, plan, project, setup, strip as plain, task, wire, type Setup } from "./helpers.ts";

function themeStub() {
    const colors: string[] = [];
    const theme: any = {
        fg: (color: string, text: string) => (colors.push(color), text),
        bg: (_color: string, text: string) => text,
        bold: (text: string) => text,
    };
    return { theme, colors };
}

function text(result: any): string {
    return result.content[0].text;
}

const second = { plan: "second", title: "second plan", goal: "g", detail: "d" };

function stored(setup: Setup, id: string): Plan {
    return JSON.parse(readFileSync(join(setup.ctx.cwd, ".pi", "plans", `${id}.json`), "utf8"));
}

describe("tools", () => {
    it("registers the five plan tools, each running sequentially", () => {
        const setup_ = setup(project());

        assert.deepEqual(Object.keys(setup_.tools).sort(), [
            "plan",
            "plan_get",
            "plan_list",
            "plan_task",
            "plan_update",
        ]);
        for (const tool of Object.values(setup_.tools) as any[]) assert.equal(tool.executionMode, "sequential");
    });
});

describe("plan", () => {
    it("writes the shell with no tasks", async () => {
        const setup_ = setup(project());
        const result = await call(setup_, "plan", plan);

        assert.equal(text(result), "foo ship the widget 0/0");
        assert.deepEqual(stored(setup_, "foo").tasks, []);
    });

    it("rejects a plan that already exists", async () => {
        const setup_ = setup(project());
        await call(setup_, "plan", plan);
        await assert.rejects(call(setup_, "plan", plan), /already exists/);
    });

    it("rejects an id that escapes the plans directory", async () => {
        const setup_ = setup(project());
        await assert.rejects(call(setup_, "plan", { ...plan, plan: "../evil" }), /kebab-case/);
        await assert.rejects(call(setup_, "plan", { ...plan, plan: "a/b" }), /kebab-case/);
        assert.equal(existsSync(join(setup_.ctx.cwd, ".pi", "plans")), false);
    });

    it("reserves the id run for /plan run", async () => {
        const setup_ = setup(project());
        await assert.rejects(call(setup_, "plan", { ...plan, plan: "run" }), /Plan id "run" is reserved/);
    });

    it('rejects an omitted required field, including the literal "null"', async () => {
        const setup_ = setup(project());
        await assert.rejects(call(setup_, "plan", { ...plan, goal: "null" }), /plan needs/);
        await assert.rejects(call(setup_, "plan", { ...plan, plan: "null" }), /plan needs/);
        await assert.rejects(call(setup_, "plan", { ...plan, goal: " " }), /plan needs/);
        await assert.rejects(call(setup_, "plan", { ...plan, detail: "  " }), /plan needs/);
        await assert.rejects(call(setup_, "plan", { ...plan, detail: "null" }), /plan needs/);
    });
});

describe("plan_task", () => {
    it("appends tasks in order and reports the id it took", async () => {
        const setup_ = setup(project());
        await call(setup_, "plan", plan);
        const first = await call(setup_, "plan_task", { plan: "foo", ...task() });
        const next = await call(setup_, "plan_task", { plan: "foo", ...wire });

        assert.equal(first.details.id, "t1");
        assert.match(text(first), /^t1 \[pending\] render the widget\nfoo 0\/1$/m);
        assert.equal(next.details.id, "t2");
        assert.match(text(next), /^t2 \[pending\] wire the tool — dependsOn t1\nfoo 0\/2$/m);
        assert.deepEqual(
            stored(setup_, "foo").tasks.map((item) => item.id),
            ["t1", "t2"],
        );
        assert.deepEqual(stored(setup_, "foo").tasks[1]!.dependsOn, ["t1"]);
    });

    it("keeps imported statuses, details and notes", async () => {
        const setup_ = setup(project());
        await create(setup_, [
            task({ title: "a", goal: "x", detail: "src/a.ts", status: "completed", notes: ["dropped the cache"] }),
            task({ title: "b", goal: "y", detail: "src/b.ts", status: "in_progress" }),
        ]);

        const imported = stored(setup_, "foo");
        assert.equal(imported.tasks[0]!.status, "completed");
        assert.deepEqual(imported.tasks[0]!.notes, ["dropped the cache"]);
        assert.equal(imported.tasks[0]!.detail, "src/a.ts");
    });

    it("rejects a dependsOn id no task has, including the task's own id", async () => {
        const setup_ = setup(project());
        await call(setup_, "plan", plan);

        await assert.rejects(call(setup_, "plan_task", { plan: "foo", ...task({ dependsOn: ["t2"] }) }), /lacks/);
        await assert.rejects(call(setup_, "plan_task", { plan: "foo", ...task({ dependsOn: ["t1"] }) }), /lacks/);
        assert.deepEqual(stored(setup_, "foo").tasks, []);
    });

    it('needs a title, a goal and a detail, and drops null and "null" optionals', async () => {
        const setup_ = setup(project());
        await call(setup_, "plan", plan);

        await assert.rejects(
            call(setup_, "plan_task", { plan: "foo", ...task({ goal: "null" }) }),
            /needs a title, a goal/,
        );
        await assert.rejects(
            call(setup_, "plan_task", { plan: "foo", ...task({ goal: " " }) }),
            /needs a title, a goal/,
        );
        await assert.rejects(
            call(setup_, "plan_task", { plan: "foo", ...task({ title: "null" }) }),
            /needs a title, a goal/,
        );
        await assert.rejects(call(setup_, "plan_task", { plan: "foo", ...task({ detail: "  " }) }), /needs a detail/);
        await assert.rejects(call(setup_, "plan_task", { plan: "foo", ...task({ detail: "null" }) }), /needs a detail/);
        await assert.rejects(
            call(setup_, "plan_task", { plan: "foo", ...task({ dependsOn: "t1" }) }),
            /t1 dependsOn must be an array/,
        );
        await assert.rejects(
            call(setup_, "plan_task", { plan: "foo", ...task({ notes: "a note" }) }),
            /t1 notes must be an array/,
        );

        await call(setup_, "plan_task", {
            plan: "foo",
            ...task({ dependsOn: ["null"], notes: ["null"], status: "null" }),
        });
        const added = stored(setup_, "foo").tasks[0]!;
        assert.deepEqual(added.dependsOn, []);
        assert.deepEqual(added.notes, []);
        assert.equal(added.status, "pending");
        assert.equal(added.detail, "src/widget.ts");
    });

    it("needs a plan that exists", async () => {
        const setup_ = setup(project());
        await assert.rejects(call(setup_, "plan_task", { plan: "foo", ...task() }), /No plan foo/);
    });
});

describe("plan_update", () => {
    it("sets the status and appends notes", async () => {
        const setup_ = setup(project());
        await create(setup_);

        const first = await call(setup_, "plan_update", {
            plan: "foo",
            task: "t1",
            status: "completed",
            note: "npm test: 1 passed",
        });
        assert.match(text(first), /t1 \[completed\]/);
        assert.match(text(first), /^foo 1\/2$/m);
        assert.doesNotMatch(text(first), /goal:/);

        await call(setup_, "plan_update", { plan: "foo", task: "t1", status: "blocked", note: "the seam moved" });
        assert.deepEqual(stored(setup_, "foo").tasks[0]!.notes, ["npm test: 1 passed", "the seam moved"]);
        assert.equal(stored(setup_, "foo").tasks[0]!.status, "blocked");
    });

    it("changes only the fields given", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const result = await call(setup_, "plan_update", { plan: "foo", task: "t1", note: "delegate reported back" });

        assert.match(text(result), /t1 \[pending\] render the widget/);
        assert.deepEqual(stored(setup_, "foo").tasks[0]!.notes, ["delegate reported back"]);
    });

    it("appends a plan note when the call names no task", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const result = await call(setup_, "plan_update", { plan: "foo", note: "Ruling: widget stays in src" });

        assert.match(text(result), /^note: Ruling: widget stays in src/m);
        assert.deepEqual(stored(setup_, "foo").notes, ["Ruling: widget stays in src"]);
        assert.deepEqual(stored(setup_, "foo").tasks[0]!.notes, []);
    });

    it("replaces a task's title, goal and detail", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const result = await call(setup_, "plan_update", {
            plan: "foo",
            task: "t2",
            title: "wire the seam",
            goal: "npm test -- seam: 1 passed",
            detail: "src/seam.ts\nWhere: src/seam.ts:12",
        });

        assert.match(text(result), /^t2 \[pending\] wire the seam — dependsOn t1$/m);
        const edited = stored(setup_, "foo");
        assert.deepEqual(edited.tasks[1], {
            id: "t2",
            title: "wire the seam",
            goal: "npm test -- seam: 1 passed",
            detail: "src/seam.ts\nWhere: src/seam.ts:12",
            dependsOn: ["t1"],
            status: "pending",
            notes: [],
        });
        assert.equal(edited.tasks[0]!.title, "render the widget");
    });

    it("replaces the plan's own fields when the call names no task", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const result = await call(setup_, "plan_update", {
            plan: "foo",
            title: "ship the seam",
            goal: "the seam ships",
            detail: "src/seam.ts",
        });

        assert.match(text(result), /^foo ship the seam 0\/2$/m);
        const edited = stored(setup_, "foo");
        assert.equal(edited.title, "ship the seam");
        assert.equal(edited.goal, "the seam ships");
        assert.equal(edited.detail, "src/seam.ts");
        assert.deepEqual(edited.notes, []);
        assert.deepEqual(
            edited.tasks.map((item) => item.title),
            ["render the widget", "wire the tool"],
        );
    });

    it("replaces dependsOn, unblocking a task a cancelled dependency held", async () => {
        const setup_ = setup(project());
        await create(setup_);
        await call(setup_, "plan_update", { plan: "foo", task: "t1", status: "cancelled", note: "dropped" });
        assert.equal(nextTask(stored(setup_, "foo")), undefined);

        const result = await call(setup_, "plan_update", { plan: "foo", task: "t2", dependsOn: [] });

        assert.match(text(result), /^t2 \[pending\] wire the tool$/m);
        assert.deepEqual(stored(setup_, "foo").tasks[1]!.dependsOn, []);
        assert.equal(nextTask(stored(setup_, "foo"))?.id, "t2");
    });

    it("rejects a dependsOn that is unknown, its own task or a cycle", async () => {
        const setup_ = setup(project());
        await create(setup_, [task(), wire, task({ title: "check the seam", dependsOn: ["t2"] })]);

        await assert.rejects(call(setup_, "plan_update", { plan: "foo", task: "t3", dependsOn: ["t9"] }), /lacks/);
        await assert.rejects(call(setup_, "plan_update", { plan: "foo", task: "t3", dependsOn: ["t3"] }), /leads back/);
        await assert.rejects(call(setup_, "plan_update", { plan: "foo", task: "t1", dependsOn: ["t3"] }), /leads back/);
        assert.deepEqual(
            stored(setup_, "foo").tasks.map((item) => item.dependsOn),
            [[], ["t1"], ["t2"]],
        );
    });

    it("rejects status or dependsOn for the plan itself", async () => {
        const setup_ = setup(project());
        await create(setup_);

        await assert.rejects(
            call(setup_, "plan_update", { plan: "foo", dependsOn: ["t1"] }),
            /needs a task to change its status or dependsOn/,
        );
        await assert.rejects(
            call(setup_, "plan_update", { plan: "foo", status: "completed", note: "done" }),
            /needs a task to change its status or dependsOn/,
        );
    });

    it('ignores the literal "null" a strict model sends for an omitted field', async () => {
        const setup_ = setup(project());
        await create(setup_);
        const result = await call(setup_, "plan_update", {
            plan: "foo",
            task: "t1",
            status: "completed",
            title: "null",
            goal: "null",
            detail: "null",
            dependsOn: ["null"],
        });

        assert.match(text(result), /^t1 \[completed\] render the widget$/m);
        const task = stored(setup_, "foo").tasks[0]!;
        assert.equal(task.title, "render the widget");
        assert.equal(task.goal, "npm test -- widget: 1 passed");
        assert.equal(task.detail, "src/widget.ts");
        assert.deepEqual(task.dependsOn, []);
    });

    it("ignores a whitespace-only note and keeps a meaningful note verbatim", async () => {
        const setup_ = setup(project());
        await create(setup_);
        await call(setup_, "plan_update", { plan: "foo", task: "t2", dependsOn: [], note: " \n\t" });
        await call(setup_, "plan_update", { plan: "foo", title: "ship the widget", note: "   " });
        const blank = stored(setup_, "foo");
        assert.deepEqual(blank.tasks[1]!.dependsOn, []);
        assert.deepEqual(blank.tasks[1]!.notes, []);
        assert.deepEqual(blank.notes, []);

        const note = "  first line\n    second line  ";
        const taskResult = await call(setup_, "plan_update", { plan: "foo", task: "t1", note });
        assert.equal(taskResult.details.note, note);
        assert.deepEqual(stored(setup_, "foo").tasks[0]!.notes, [note]);
    });

    it("rejects a call that changes no field, a missing task, or a missing plan", async () => {
        const setup_ = setup(project());
        await create(setup_);

        await assert.rejects(call(setup_, "plan_update", { plan: "foo", task: "t1" }), /needs status, note/);
        await assert.rejects(call(setup_, "plan_update", { plan: "foo" }), /needs a task, or a note/);
        await assert.rejects(
            call(setup_, "plan_update", { plan: "foo", task: "t1", note: " \t " }),
            /needs status, note/,
        );
        await assert.rejects(call(setup_, "plan_update", { plan: "foo", note: " \n " }), /needs a task, or a note/);
        await assert.rejects(
            call(setup_, "plan_update", { plan: "foo", task: "t9", status: "completed" }),
            /no task t9/,
        );
        await assert.rejects(call(setup_, "plan_update", { plan: "nope", note: "x" }), /No plan nope/);
    });
});

describe("plan_get", () => {
    it("returns the overview, or one task as a brief slice", async () => {
        const setup_ = setup(project());
        await create(setup_);

        const whole = await call(setup_, "plan_get", { plan: "foo" });
        assert.match(text(whole), /# Plan foo: ship the widget \(0\/2 closed\)/);
        assert.match(text(whole), /## Goal\nthe widget ships/);
        assert.match(text(whole), /## Detail\nsrc\/widget\.ts renders nothing yet/);
        assert.match(
            text(whole),
            /## Tasks\nt1 \[pending\] render the widget\nt2 \[pending\] wire the tool — dependsOn t1/,
        );
        assert.doesNotMatch(text(whole), /### Detail/, "the overview carries rows, not every brief");

        const slice = await call(setup_, "plan_get", { plan: "foo", task: "t2" });
        assert.match(
            text(slice),
            /^# Plan foo: ship the widget \(0\/2 closed\)\n\n## Task t2 \[pending\]: wire the tool/,
        );
        assert.match(text(slice), /Depends on: t1/);
        assert.match(text(slice), /### Goal\nnpm run check: no errors/);
        assert.doesNotMatch(text(slice), /render the widget/);
        assert.doesNotMatch(text(slice), /the widget ships/, "the plan goal stays out of the task slice");
        assert.doesNotMatch(text(slice), /src\/widget\.ts renders nothing yet/, "so does the plan detail");
    });

    it("keeps a multi-line note inside its list item", async () => {
        const setup_ = setup(project());
        await create(setup_, [task({ notes: ["first line\nsecond line"] })]);

        const result = await call(setup_, "plan_get", { plan: "foo", task: "t1" });
        assert.match(text(result), /### Notes\n- first line\n {2}second line/);
    });

    it('drops a null or "null" task, and rejects a missing task or plan', async () => {
        const setup_ = setup(project());
        await create(setup_);

        const whole = await call(setup_, "plan_get", { plan: "foo", task: "null" });
        assert.match(text(whole), /## Tasks\nt1 \[pending\] render the widget/);

        await assert.rejects(call(setup_, "plan_get", { plan: "foo", task: "t9" }), /no task t9/);
        await assert.rejects(call(setup_, "plan_get", { plan: "missing" }), /No plan missing/);
    });
});

describe("plans directory", () => {
    it("reads a worktree clone's plans from its ancestor, writing none in the clone", async () => {
        const main = project();
        execFileSync("git", ["init", "-q"], { cwd: main });
        await create(setup(main));

        const clone = join(main, ".pi", "worktrees", "x");
        mkdirSync(clone, { recursive: true });
        execFileSync("git", ["init", "-q"], { cwd: clone });
        const subagent = setup(clone);

        const brief = await call(subagent, "plan_get", { plan: "foo", task: "t2" });
        assert.match(text(brief), /## Task t2 \[pending\]: wire the tool/);
        assert.equal(existsSync(join(clone, ".pi", "plans")), false, "the clone gets no plans dir of its own");
    });

    it("keeps plans under its own root outside a worktree clone", async () => {
        const root = project();
        execFileSync("git", ["init", "-q"], { cwd: root });

        await call(setup(root), "plan", plan);

        assert.equal(existsSync(join(root, ".pi", "plans", "foo.json")), true);
        assert.match(readFileSync(join(root, ".git", "info", "exclude"), "utf8"), /\.pi\/plans\//);
    });
});

describe("plan_list", () => {
    it("lists plans with their title and count, newest write first", async () => {
        const setup_ = setup(project());
        await call(setup_, "plan", plan);
        await call(setup_, "plan", second);
        const dir = join(setup_.ctx.cwd, ".pi", "plans");
        // Every plan write bumps mtime, so the one written last is the one being worked on.
        utimesSync(join(dir, "foo.json"), new Date(1000), new Date(2000));
        utimesSync(join(dir, "second.json"), new Date(1000), new Date(1000));

        assert.deepEqual(
            listPlans(setup_.ctx.cwd).plans.map((item) => item.id),
            ["foo", "second"],
        );
        assert.deepEqual(text(await call(setup_, "plan_list")).split("\n"), [
            "foo ship the widget 0/0",
            "second second plan 0/0",
        ]);
    });

    it("ranks in-progress plans over pending over completed, whatever the mtime", async () => {
        const setup_ = setup(project());
        const dir = join(setup_.ctx.cwd, ".pi", "plans");
        const ids = { done: "completed", idle: "pending", live: "in_progress" };
        for (const [id, status] of Object.entries(ids)) {
            await call(setup_, "plan", { plan: id, title: id, goal: "g", detail: "d" });
            const file = join(dir, `${id}.json`);
            const stored_ = JSON.parse(readFileSync(file, "utf8"));
            stored_.tasks = [{ id: "t1", title: "t", goal: "g", detail: "d", status, dependsOn: [], notes: [] }];
            writeFileSync(file, JSON.stringify(stored_));
        }
        utimesSync(join(dir, "done.json"), new Date(3000), new Date(3000));
        utimesSync(join(dir, "idle.json"), new Date(2000), new Date(2000));
        utimesSync(join(dir, "live.json"), new Date(1000), new Date(1000));

        assert.deepEqual(
            listPlans(setup_.ctx.cwd).plans.map((item) => item.id),
            ["live", "idle", "done"],
        );
    });

    it("lists the named plan's tasks in that plan's order", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const result = await call(setup_, "plan_list", { plan: "foo" });

        assert.equal(
            text(result),
            ["t1 [pending] render the widget", "t2 [pending] wire the tool — dependsOn t1"].join("\n"),
        );
        assert.equal(result.details.plan.id, "foo");

        await call(setup_, "plan", second);
        assert.match(text(await call(setup_, "plan_list", { plan: "second" })), /^No tasks in second yet\.$/);
    });

    it("rejects a plan the project lacks", async () => {
        const setup_ = setup(project());
        await create(setup_);
        await assert.rejects(call(setup_, "plan_list", { plan: "nope" }), /No plan nope in .*; run plan_list/);
    });

    it('lists every plan for the literal "null" a strict model sends', async () => {
        const setup_ = setup(project());
        await create(setup_);
        const result = await call(setup_, "plan_list", { plan: "null" });

        assert.match(text(result), /^foo ship the widget 0\/2$/);
        assert.equal(result.details.plan, undefined);
    });

    it("names unreadable plan files instead of failing", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const dir = join(setup_.ctx.cwd, ".pi", "plans");
        writeFileSync(join(dir, "broken.json"), "{ not json");
        writeFileSync(join(dir, "shape.json"), JSON.stringify({ name: "shape", goal: "g" }));
        // An old plan file is not migrated; it is skipped like any other file with the wrong shape.
        writeFileSync(
            join(dir, "old.json"),
            JSON.stringify({
                name: "old",
                goal: "g",
                context: "c",
                tasks: [{ id: "t1", title: "a", blockedBy: [], doneWhen: "x", status: "pending", notes: [] }],
            }),
        );
        // The plan shell is current but the tasks keep the old fields, so the whole file stays unreadable.
        writeFileSync(
            join(dir, "half.json"),
            JSON.stringify({
                id: "half",
                title: "half migrated",
                goal: "g",
                detail: "d",
                notes: [],
                tasks: [
                    { id: "t1", title: "a", where: "x", blockedBy: [], doneWhen: "y", status: "pending", notes: [] },
                ],
            }),
        );
        // A current shell with an unusable task field is no plan either: the inspector would crash on it.
        for (const [file, task] of [
            ["bad-detail", { title: "a", goal: "g", detail: 5, status: "pending" }],
            ["bad-status", { title: "a", goal: "g", detail: "d", status: "paused" }],
            [
                "bad-notes",
                { id: "t1", title: "a", goal: "g", detail: "d", dependsOn: [], status: "pending", notes: [5] },
            ],
        ] as const)
            writeFileSync(
                join(dir, `${file}.json`),
                JSON.stringify({ id: file, title: "t", goal: "g", detail: "d", notes: [], tasks: [task] }),
            );
        const result = await call(setup_, "plan_list");
        assert.match(text(result), /foo ship the widget 0\/2/);
        assert.match(text(result), /\? broken unreadable/);
        assert.match(text(result), /\? shape unreadable/);
        assert.match(text(result), /\? old unreadable/);
        assert.match(text(result), /\? half unreadable/);
        assert.match(text(result), /\? bad-detail unreadable/);
        assert.match(text(result), /\? bad-status unreadable/);
        assert.match(text(result), /\? bad-notes unreadable/);
        await assert.rejects(call(setup_, "plan_get", { plan: "half" }), /No plan half/);
    });
});

describe("/plan", () => {
    it("lists the plans as text outside the TUI", async () => {
        const setup_ = setup(project());
        await create(setup_);
        setup_.ctx.mode = "print";

        await setup_.commands.plan!.handler("", setup_.ctx);
        assert.match(setup_.notes[0]!, /foo ship the widget 0\/2/);
    });

    it("prints the named plan as text outside the TUI", async () => {
        const setup_ = setup(project());
        await create(setup_);
        setup_.ctx.mode = "print";

        await setup_.commands.plan!.handler("foo", setup_.ctx);
        assert.match(setup_.notes.at(-1)!, /## Goal\nthe widget ships/);
        assert.match(setup_.notes.at(-1)!, /## Task t1 \[pending\]: render the widget/);
    });

    it("opens the picker as a full-screen overlay", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const keys: any = { matches: () => false, getKeys: () => [] };
        let screen: unknown;
        setup_.ctx.ui.custom = (factory: any, options: any) => {
            screen = options;
            factory({ terminal: { rows: 20 }, requestRender() {} }, themeStub().theme, keys, () => {});
            return Promise.resolve();
        };
        await setup_.commands.plan!.handler("", setup_.ctx);
        assert.deepEqual(screen, {
            overlay: true,
            overlayOptions: { width: "100%", maxHeight: "100%", row: 0, col: 0 },
        });
    });

    it("opens the inspector on the plan it was given", async () => {
        const setup_ = setup(project());
        await create(setup_);
        await call(setup_, "plan", second);
        const keys: any = { matches: () => false, getKeys: () => [] };
        let view: any;
        setup_.ctx.ui.custom = (factory: any) => {
            view = factory({ terminal: { rows: 20 }, requestRender() {} }, themeStub().theme, keys, () => {});
            return Promise.resolve();
        };

        await setup_.commands.plan!.handler("second", setup_.ctx);
        assert.ok(
            view.render(100).some((line: string) => line.includes("second plan")),
            "opened on second",
        );
    });

    it("hands the plan to a fresh session on run", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const calls: any[] = [];
        setup_.ctx.newSession = async (options: any) => (calls.push(options), { cancelled: false });
        const asked: [string, string][] = [];
        setup_.ctx.ui.confirm = async (title: string, message: string) => (asked.push([title, message]), true);

        await setup_.commands.plan!.handler("run foo", setup_.ctx);

        assert.deepEqual(asked, [
            ["Run plan foo?", "Starts a fresh session that executes it. This session stays on disk."],
        ]);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].parentSession, "/tmp/parent.jsonl");
        const appended: any[] = [];
        await calls[0].setup({ appendMessage: (message: any) => appended.push(message) });
        assert.equal(appended.length, 1);
        assert.equal(appended[0].role, "user");
        assert.equal(appended[0].content[0].text, planOverview(stored(setup_, "foo")));
        const sent: string[] = [];
        await calls[0].withSession({ sendUserMessage: async (message: string) => sent.push(message) });
        assert.match(sent[0]!, /Execute the plan above \(plan foo\)\./);
    });

    it("refuses to run a plan while the session is busy", async () => {
        const setup_ = setup(project());
        await create(setup_);
        setup_.ctx.isIdle = () => false;
        let calls = 0;
        setup_.ctx.newSession = async () => (calls++, { cancelled: false });

        await setup_.commands.plan!.handler("run foo", setup_.ctx);

        assert.equal(calls, 0);
        assert.match(setup_.notes.at(-1)!, /Finish the running turn first, then run the plan\./);
    });

    it("starts no session when the confirmation is declined, and asks nothing without UI", async () => {
        const setup_ = setup(project());
        await create(setup_);
        let calls = 0;
        setup_.ctx.newSession = async () => (calls++, { cancelled: false });
        const asked: [string, string][] = [];
        setup_.ctx.ui.confirm = async (title: string, message: string) => (asked.push([title, message]), false);

        await setup_.commands.plan!.handler("run foo", setup_.ctx);

        assert.equal(calls, 0);
        assert.deepEqual(asked, [
            ["Run plan foo?", "Starts a fresh session that executes it. This session stays on disk."],
        ]);
        setup_.ctx.hasUI = false;
        await setup_.commands.plan!.handler("run foo", setup_.ctx);
        assert.equal(calls, 1);
        assert.equal(asked.length, 1, "no dialog without UI");
    });

    it("completes plan ids, filtered ids and the run form", async () => {
        const setup_ = setup(project());
        await create(setup_);
        await call(setup_, "plan", { plan: "my-plan", title: "mine", goal: "g", detail: "d" });
        const cwd = process.cwd();
        process.chdir(setup_.ctx.cwd);
        try {
            const complete = setup_.commands.plan!.getArgumentCompletions;
            const values = async (prefix: string) => (await complete(prefix)).map((item: any) => item.value);

            assert.deepEqual((await values("")).sort(), ["foo", "my-plan", "run "]);
            assert.deepEqual(await values("my"), ["my-plan"]);
            assert.deepEqual(await values("r"), ["run "]);
            assert.deepEqual((await values("run ")).sort(), ["run foo", "run my-plan"]);
            assert.deepEqual(await values("run f"), ["run foo"]);
            const runItem = (await complete("")).find((item: any) => item.value === "run ");
            assert.equal(runItem.description, "hand the plan to a fresh session");
        } finally {
            process.chdir(cwd);
        }
    });
});

describe("nextTask", () => {
    function plan(tasks: Array<Partial<PlanTask>>): Plan {
        return {
            id: "p",
            title: "t",
            goal: "g",
            detail: "d",
            notes: [],
            tasks: tasks.map((task, index) => ({
                id: `t${index + 1}`,
                title: "x",
                goal: "y",
                detail: "",
                dependsOn: [],
                status: "pending",
                notes: [],
                ...task,
            })),
        };
    }

    it("skips a pending task whose dependency is open", () => {
        assert.equal(nextTask(plan([{ dependsOn: ["t2"] }, {}]))?.id, "t2");
        assert.equal(nextTask(plan([{}, { dependsOn: ["t1"] }]))?.id, "t1");
        assert.equal(nextTask(plan([{ status: "in_progress" }, { dependsOn: ["t1"] }])), undefined);
    });

    it("treats a cancelled task as closed but not as a satisfied dependency", () => {
        assert.equal(nextTask(plan([{ status: "completed" }, { dependsOn: ["t1"] }]))?.id, "t2");
        assert.equal(nextTask(plan([{ status: "cancelled" }, { dependsOn: ["t1"] }])), undefined);
        assert.equal(nextTask(plan([{ status: "cancelled" }, {}]))?.id, "t2");
    });

    it("counts a cancelled task as closed in the plan's progress and status", () => {
        const mixed = plan([{ status: "completed" }, { status: "cancelled" }]);

        assert.equal(planCount(mixed), "2/2");
        assert.equal(planStatus(mixed), "completed");
        assert.equal(planStatus(plan([{ status: "completed" }, { status: "blocked" }])), "pending");
    });
});

describe("PlansScreen", () => {
    const foo: Plan = {
        id: "foo",
        title: "ship the widget",
        goal: "ship the widget",
        detail: "c",
        notes: [],
        tasks: [
            {
                id: "t1",
                title: "render the widget",
                goal: "npm test: 1 passed",
                detail: "src/widget.ts",
                dependsOn: [],
                status: "completed",
                notes: ["dropped the cache"],
            },
            {
                id: "t2",
                title: "wire the tool",
                goal: "npm run check",
                detail: "src/tool.ts",
                dependsOn: ["t1"],
                status: "in_progress",
                notes: ["npm run check: no errors", "wired the dispatcher"],
            },
        ],
    };
    const bar: Plan = { id: "bar", title: "other plan", goal: "other goal", detail: "c", notes: [], tasks: [] };

    function screen(
        selected: string | undefined,
        height = 16,
        unreadable: string[] = [],
        theme = themeStub().theme,
        plans: Plan[] = [foo, bar],
        onRun?: (plan: Plan) => void,
    ) {
        const keys: any = {
            matches: (data: string, id: string) => data === id,
            getKeys: (id: string) => [id],
        };
        const drawn = { count: 0 };
        const closed = { count: 0 };
        const value = new PlansScreen({
            plans,
            selected,
            unreadable,
            theme,
            keys,
            height: () => height,
            onClose: () => (closed.count += 1),
            onRun,
            requestRender: () => (drawn.count += 1),
        });
        return { value, drawn, closed };
    }

    it("renders the sidebar and the selected plan's detail", () => {
        const { value } = screen("foo", 17);
        const lines = value.render(100);
        assert.equal(lines.length, 17);
        assert.match(lines[0]!, /\[Plans\]  Tasks · 2 in \.pi\/plans/);
        const sidebar = lines.slice(2, 8).map((line) => line.split("│")[0]!.trimEnd());
        assert.deepEqual(sidebar, [
            "› ◐ foo",
            "    ship the widget",
            "    1/2",
            "  ○ bar",
            "    other plan",
            "    0/0",
        ]);
        assert.ok(
            lines.some((line) => line.includes("│ ◐ foo ship the widget 1/2")),
            "the header shows the plan's progress",
        );
        const rule = lines.find((line) => line.trimEnd().includes("Tasks ─"))!;
        assert.ok(!/[0-9]+\/[0-9]+/.test(rule), "the count lives in the header, not the rule");
        assert.ok(
            lines.some((line) => line.includes("│ ship the widget")),
            "the goal opens the body",
        );
        assert.ok(lines.some((line) => line.includes("◐ t2 wire the tool") && !line.includes("after")));
        assert.ok(lines.some((line) => line.includes("◐ t2 wire the tool")));
        assert.ok(!lines.some((line) => /wire the tool.*t2$/.test(line.trimEnd())), "the id stays on the left");
        assert.ok(!lines.some((line) => line.includes("dropped the cache")), "a completed task is one line");
        // The bottom rule and footer close the screen, so the counter is the third-to-last row.
        assert.ok(lines.at(-3)!.endsWith("1–11/15"), "the tasks scroll under the counter");
        for (const line of lines) assert.ok(visibleWidth(line) <= 100);

        value.handleInput("app.tools.expand");
        value.handleInput("\x1b[C");
        value.handleInput("tui.altScreen.bottom");
        assert.ok(value.render(100).some((line) => line.trimEnd().includes("Detail ─")));
    });

    it("labels a completed task's notes once the details are expanded", () => {
        const { value } = screen("foo", 40);
        assert.ok(!value.render(100).some((line) => line.includes("dropped the cache")));

        value.handleInput("app.tools.expand");
        const expanded = value.render(100).map(plain);
        const label = expanded.findIndex((line) => /│ +Notes$/.test(line.trimEnd()));
        assert.ok(label >= 0, "the notes carry a label");
        assert.ok(expanded[label + 1]!.includes("dropped the cache"));
    });

    it("keeps the plan's own detail and notes, and hides the task fields until expanded", () => {
        const { value } = screen("foo", 50);
        foo.notes = ["Ruling: widget stays in src"];
        try {
            const collapsed = value.render(100).map(plain);
            assert.ok(!collapsed.some((line) => line.includes("npm run check")), "no task goal");
            assert.ok(
                collapsed.some((line) => line.includes("Detail ─")),
                "the plan detail always shows",
            );
            assert.ok(
                collapsed.some((line) => line.includes("Ruling: widget stays in src")),
                "the plan notes always show",
            );
            assert.ok(!collapsed.some((line) => line.includes("src/tool.ts")), "no task detail");

            value.handleInput("app.tools.expand");
            const expanded = value.render(100).map(plain);
            assert.ok(expanded.some((line) => line.includes("npm run check")));
            assert.ok(expanded.some((line) => line.includes("src/tool.ts")));
        } finally {
            foo.notes = [];
        }
    });

    it("puts each field label on a line of its own, with its value below it", () => {
        const { value } = screen("foo", 50);
        value.handleInput("app.tools.expand");
        const lines = value.render(100).map(plain);
        const start = lines.findLastIndex((line) => /│ +Goal$/.test(line.trimEnd()));
        assert.ok(start >= 0);
        assert.match(lines[start + 1]!.trimEnd(), /│ +npm run check$/);
        assert.match(lines[start + 2]!.trimEnd(), /│$/);
        assert.match(lines[start + 3]!.trimEnd(), /│ +Detail$/);
        assert.match(lines[start + 4]!.trimEnd(), /│ +src\/tool\.ts$/);
    });

    it("puts the blockers after the title instead of at the right edge", () => {
        const { value } = screen("foo", 40);
        foo.tasks[0]!.status = "pending";
        try {
            const lines = value.render(100).map(plain);
            assert.match(
                lines.find((line) => line.includes("wire the tool"))!.trimEnd(),
                /│ +◐ t2 wire the tool · dependsOn t1$/,
            );
        } finally {
            foo.tasks[0]!.status = "completed";
        }
    });

    it("uses the whole width of the right pane", () => {
        const { value } = screen("foo", 40);
        const goal = foo.goal;
        foo.goal = "g".repeat(130);
        try {
            const lines = value.render(200);
            assert.ok(
                lines.some((line) => line.includes(`│ ${"g".repeat(130)}`)),
                "a long line is not capped",
            );
            assert.equal(visibleWidth(lines.at(-3)!), 200, "the counter sits at the right edge");
        } finally {
            foo.goal = goal;
        }
    });

    it("wraps only headings and labels in accent, over text content", () => {
        const marked: any = {
            fg: (color: string, text: string) => `<${color}>${text}`,
            bg: (color: string, text: string) => `<${color}>${text}`,
            bold: (text: string) => text,
        };
        const { value } = screen("foo", 40, [], marked);
        value.handleInput("app.tools.expand");
        const lines = value.render(100);

        assert.ok(lines.some((line) => line.includes("<accent>Goal")));
        assert.ok(lines.some((line) => line.includes("<accent>Detail")));
        assert.ok(lines.some((line) => line.includes("<accent>Tasks ")));
        assert.ok(
            lines.some((line) => line.includes("<accent>t2")),
            "the task id is accent, on the left",
        );
        assert.ok(lines.some((line) => line.includes("<text>ship the widget")));
        assert.ok(lines.some((line) => line.includes("<text>npm run check")));
        assert.ok(
            lines.some((line) => line.includes("<text>npm run check: no errors")),
            "notes are text",
        );

        value.handleInput("\x1b[C");
        value.handleInput("tui.altScreen.bottom");
        const bottom = value.render(100);
        assert.ok(bottom.some((line) => line.includes("<accent>Detail ")));
        assert.ok(
            bottom.some((line) => /<text>c\b/.test(line)),
            "the detail prose is text",
        );
    });

    it("draws each task as a status-tinted block, header then fields in order", () => {
        const { value } = screen("foo", 40);
        value.handleInput("app.tools.expand");
        const rows = value
            .render(100)
            .map(plain)
            .map((line) => line.replace(/^\s*│\s+/, "").trimEnd());
        const start = rows.indexOf("◐ t2 wire the tool");
        assert.ok(start > 0);
        assert.deepEqual(rows.slice(start, start + 12), [
            "◐ t2 wire the tool",
            "",
            "Goal",
            "npm run check",
            "",
            "Detail",
            "src/tool.ts",
            "",
            "Notes",
            "npm run check: no errors",
            "",
            "wired the dispatcher",
        ]);
        assert.equal(rows[start - 1], "", "a blank row separates the blocks");
        assert.equal(rows[rows.indexOf("✓ t1 render the widget") + 1], "", "a completed task stays one row");

        const marked: any = {
            fg: (color: string, text: string) => `<${color}>${text}`,
            bg: (color: string, text: string) => `<${color}>${text}`,
            bold: (text: string) => text,
        };
        const tinted = screen("foo", 40, [], marked).value.render(100);
        assert.ok(tinted.some((line) => line.includes("<toolSuccessBg>") && line.includes("render the widget")));
        assert.ok(tinted.some((line) => line.includes("<toolPendingBg>") && line.includes("wire the tool")));
    });

    it("renders plan notes as a list under their own section", () => {
        const { value } = screen("foo", 50);
        foo.notes = ["Ruling: widget stays in src", "second ruling"];
        try {
            value.handleInput("app.tools.expand");
            const lines = value
                .render(100)
                .map(plain)
                .map((line) => line.trimEnd());
            const start = lines.findIndex((line) => line.includes("Notes ─"));
            assert.ok(start >= 0, "the notes carry a section rule");
            assert.match(lines[start + 1]!, /│ - Ruling: widget stays in src$/);
            assert.match(lines[start + 2]!, /│ - second ruling$/);
        } finally {
            foo.notes = [];
        }
    });

    it("renders markdown in the plan detail, code spans and single newlines included", () => {
        const { value } = screen("foo", 50);
        const detail = foo.detail;
        foo.detail = "Uses `Foo.bar` in the seam\nthen a second line";
        try {
            value.handleInput("app.tools.expand");
            const lines = value.render(100).map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""));
            const start = lines.findIndex((line) => line.includes("Uses Foo.bar in the seam"));
            assert.ok(start >= 0, "the code span renders without backticks");
            assert.ok(!lines.some((line) => line.includes("`Foo.bar`")));
            assert.ok(lines[start + 1]!.includes("then a second line"), "a single newline stays a line break");
        } finally {
            foo.detail = detail;
        }
    });

    it("moves the cursor with the keyboard and keeps the detail in step", () => {
        const { value, drawn } = screen("foo");
        value.render(100);

        value.handleInput("tui.select.down");

        assert.equal(drawn.count, 1);
        assert.ok(value.render(100).some((line) => line.includes("other goal")));
    });

    it("names unreadable plan files", () => {
        const { value } = screen("foo", 16, ["broken"]);
        const lines = value.render(100);
        assert.match(lines[0]!, /\[Plans\]  Tasks · 3 in \.pi\/plans/);
        assert.ok(lines.some((line) => line.includes("? broken unreadable")));
    });

    it("scrolls the plans so the selected one stays in the sidebar window", () => {
        const many = Array.from({ length: 6 }, (_, i) => ({ ...bar, id: `p${i}` }));
        const { value } = screen("p5", 10, [], themeStub().theme, many);
        const sidebar = value.render(100).map((line) => line.split("│")[0]!.trimEnd());
        assert.ok(sidebar.includes("› ○ p5"), "the selected plan is in view");
        assert.ok(!sidebar.some((line) => /○ p[0-3]$/.test(line)), "the plans above it scrolled out");
    });
    it("selects a plan with a click on any of its sidebar rows", () => {
        const { value } = screen("foo");
        value.render(100);
        value.handleMouse({ type: "click", button: "left", x: 1, y: 6 } as any);
        assert.ok(value.render(100).some((line) => line.includes("other goal")));
    });

    it("moves the focus between the panes with ←/→, and the keys follow it", () => {
        const { value } = screen("foo");
        assert.match(value.render(100)[0]!, /^\[Plans\]  Tasks/);

        value.handleInput("\x1b[C");
        assert.match(value.render(100)[0]!, /^Plans  \[Tasks\]/);
        value.handleInput("tui.select.down");
        assert.ok(value.render(100).at(-3)!.endsWith("2–11/15"), "↓ scrolled the tasks instead of moving to bar");

        value.handleInput("\x1b[D");
        value.handleInput("tui.select.down");
        assert.ok(
            value.render(100).some((line) => line.includes("other goal")),
            "↓ moved the cursor again",
        );
    });

    it("scrolls the tasks on a wheel, and selects a plan when the wheel is over the sidebar", () => {
        const { value } = screen("foo");
        value.render(100);

        value.handleMouse({ type: "wheel", x: 80, y: 5, wheelDelta: 9 } as any);
        assert.ok(value.render(100).at(-3)!.endsWith("6–15/15"), "nine lines down stops at the plan's end");
        value.handleMouse({ type: "wheel", x: 1, y: 4, wheelDelta: 1 } as any);
        assert.ok(value.render(100).some((line) => line.includes("other goal")));
    });

    it("runs the selected plan on Enter after closing, and ignores Enter with no readable plan", () => {
        const runs: Plan[] = [];
        const { value, closed } = screen("foo", 16, [], themeStub().theme, [foo, bar], (plan) => runs.push(plan));

        value.handleInput("tui.select.confirm");

        assert.equal(closed.count, 1);
        assert.deepEqual(runs, [foo]);
        const empty = screen(undefined, 16, ["broken"], themeStub().theme, [], (plan) => runs.push(plan));
        empty.value.handleInput("tui.select.confirm");
        assert.equal(empty.closed.count, 0);
        assert.deepEqual(runs, [foo]);
    });
});
