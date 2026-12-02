import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { call, create, plan, project, setup, strip, task, wire, type Setup } from "./helpers.ts";

/** Every token renders as plain text, so assertions read the stripped output directly. */
const theme: any = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const context: any = { isError: false, keyHint: () => "to expand" };

function view(setup: Setup, tool: string, result: any, expanded = false, isError = false): string[] {
    const component = setup.tools[tool]!.renderResult(result, { expanded, isPartial: false }, theme, {
        ...context,
        expanded,
        isError,
    });
    // Text pads every row to the width and markdown colors it, so compare the visible text only.
    return component.render(100).map((line: string) => strip(line).trimEnd());
}

describe("plan_task", () => {
    it("renders the new task's row and where the plan now stands", async () => {
        const setup_ = setup(project());
        await call(setup_, "plan", plan);
        const result = await call(setup_, "plan_task", { plan: "foo", ...task() });

        assert.deepEqual(view(setup_, "plan_task", result), [
            "",
            "○ t1 render the widget",
            "○ foo ship the widget 0/1",
        ]);
    });

    it("shows the blockers still open after the title", async () => {
        const setup_ = setup(project());
        await call(setup_, "plan", plan);
        await call(setup_, "plan_task", { plan: "foo", ...task() });
        const result = await call(setup_, "plan_task", { plan: "foo", ...wire });

        assert.deepEqual(view(setup_, "plan_task", result), [
            "",
            "○ t2 wire the tool · dependsOn t1",
            "○ foo ship the widget 0/2",
        ]);
    });

    it("shows an unknown status as its raw value", async () => {
        const setup_ = setup(project());
        await call(setup_, "plan", plan);
        const result: any = await call(setup_, "plan_task", { plan: "foo", ...task() });
        result.details.plan.tasks[0].status = "done";

        assert.deepEqual(view(setup_, "plan_task", result), [
            "",
            "done t1 render the widget",
            "○ foo ship the widget 0/1",
        ]);
    });
});

describe("plan_update", () => {
    it("renders the changed task, where the plan stands and the note", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const result = await call(setup_, "plan_update", {
            plan: "foo",
            task: "t1",
            status: "completed",
            note: "npm test: 1 passed",
        });

        assert.deepEqual(view(setup_, "plan_update", result), [
            "",
            "✓ t1 render the widget",
            "  npm test: 1 passed",
            "○ foo ship the widget 1/2",
        ]);
    });

    it("wraps a long note under its label", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const note = Array.from({ length: 60 }, (_, index) => `w${index}`).join(" ");
        const result = await call(setup_, "plan_update", { plan: "foo", task: "t1", note });
        const lines = view(setup_, "plan_update", result);

        const start = lines.findIndex((line) => line.startsWith("  w0 "));
        assert.ok(start >= 0);
        assert.match(lines[start + 1]!, /^ {2}w/);
    });

    it("omits the note row when the call only changed the status", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const result = await call(setup_, "plan_update", { plan: "foo", task: "t1", status: "blocked" });

        assert.deepEqual(view(setup_, "plan_update", result), [
            "",
            "✗ t1 render the widget",
            "○ foo ship the widget 0/2",
        ]);
    });

    it("renders a plan note when the call names no task", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const result = await call(setup_, "plan_update", { plan: "foo", note: "Ruling: widget stays in src" });

        assert.deepEqual(view(setup_, "plan_update", result), [
            "",
            "  Ruling: widget stays in src",
            "○ foo ship the widget 0/2",
        ]);
    });

    it("counts a cancelled task as closed, so the plan can finish without completing it", async () => {
        const setup_ = setup(project());
        await create(setup_);

        const result = await call(setup_, "plan_update", {
            plan: "foo",
            task: "t1",
            status: "cancelled",
            note: "superseded by t2",
        });

        assert.deepEqual(view(setup_, "plan_update", result), [
            "",
            "✗ t1 render the widget",
            "  superseded by t2",
            "○ foo ship the widget 1/2",
        ]);
    });
});

describe("plan_get", () => {
    it("renders the overview as markdown", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const lines = view(setup_, "plan_get", await call(setup_, "plan_get", { plan: "foo" }), true);

        assert.equal(lines[0], "");
        assert.equal(lines[1], "Plan foo: ship the widget (0/2 closed)");
        assert.ok(lines.includes("Tasks"));
        assert.ok(lines.includes("t1 [pending] render the widget"));
        assert.ok(lines.includes("t2 [pending] wire the tool — dependsOn t1"));
        assert.ok(lines.includes("the widget ships"));
        assert.ok(lines.includes("src/widget.ts renders nothing yet"));
    });

    it("renders one task under the plan's heading in one line", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const lines = view(setup_, "plan_get", await call(setup_, "plan_get", { plan: "foo", task: "t2" }), true);

        assert.ok(lines.includes("Plan foo: ship the widget (0/2 closed)"));
        assert.ok(lines.includes("Depends on: t1"));
        assert.ok(lines.includes("npm run check: no errors"));
        assert.ok(lines.includes("src/tool.ts"));
        assert.ok(!lines.some((line) => line.includes("render the widget")));
        assert.ok(!lines.includes("the widget ships"), "the plan goal stays out");
        assert.ok(!lines.some((line) => line.includes("renders nothing yet")), "so does the plan detail");
    });

    it("caps the task brief until the result is expanded", async () => {
        const setup_ = setup(project());
        await create(setup_);
        const result = await call(setup_, "plan_get", { plan: "foo", task: "t2" });

        const collapsed = view(setup_, "plan_get", result);
        const expanded = view(setup_, "plan_get", result, true);

        assert.equal(collapsed.length, 12);
        assert.equal(collapsed.at(-1), `... (${expanded.length - 11} more lines, to expand)`);
        assert.ok(expanded.includes("src/tool.ts"), "the expansion shows the whole brief");
        assert.ok(!expanded.some((line) => line.includes("more lines")));
    });
});

describe("plan", () => {
    it("renders the new plan's status line", async () => {
        const setup_ = setup(project());
        const lines = view(setup_, "plan", await call(setup_, "plan", plan));

        assert.deepEqual(lines, ["", "○ foo ship the widget 0/0"]);
    });
});

describe("plan_list", () => {
    it("renders one plan line per plan, then any unreadable file", async () => {
        const setup_ = setup(project());
        await create(setup_);
        await call(setup_, "plan", { plan: "second", title: "second plan", goal: "g", detail: "d" });
        await call(setup_, "plan_task", { plan: "second", ...task() });
        await call(setup_, "plan_update", { plan: "foo", task: "t1", status: "completed" });
        await call(setup_, "plan_update", { plan: "foo", task: "t2", status: "in_progress" });
        writeFileSync(join(setup_.ctx.cwd, ".pi", "plans", "broken.json"), "{ not json");

        const lines = view(setup_, "plan_list", await call(setup_, "plan_list"));
        assert.deepEqual(lines, ["", "◐ foo ship the widget 1/2", "○ second second plan 0/1", "? broken unreadable"]);
    });

    it("falls back to the empty message when the project has no plans", async () => {
        const setup_ = setup(project());
        const lines = view(setup_, "plan_list", await call(setup_, "plan_list"));

        assert.equal(lines.length, 2);
        assert.match(lines[1]!, /^✓ No plans in .*\.pi\/plans\.$/);
    });

    it("caps a long list and matches pi's expand hint when collapsed", async () => {
        const setup_ = setup(project());
        for (let index = 1; index <= 13; index++)
            await call(setup_, "plan", { plan: `p${index}`, title: `plan ${index}`, goal: "g", detail: "d" });
        const result = await call(setup_, "plan_list");

        const collapsed = view(setup_, "plan_list", result);
        assert.equal(collapsed.length, 12);
        assert.equal(collapsed.at(-1), "... (3 more lines, to expand)");

        const expanded = view(setup_, "plan_list", result, true);
        assert.equal(expanded.length, 14);
        assert.equal(expanded[1], "○ p13 plan 13 0/0");
        assert.equal(expanded.at(-1), "○ p1 plan 1 0/0");
    });

    it("renders one task row each, with open blockers only", async () => {
        const setup_ = setup(project());
        await create(setup_);

        assert.deepEqual(view(setup_, "plan_list", await call(setup_, "plan_list", { plan: "foo" })), [
            "",
            "○ t1 render the widget",
            "○ t2 wire the tool · dependsOn t1",
        ]);

        await call(setup_, "plan_update", { plan: "foo", task: "t1", status: "completed" });
        assert.deepEqual(view(setup_, "plan_list", await call(setup_, "plan_list", { plan: "foo" })), [
            "",
            "✓ t1 render the widget",
            "○ t2 wire the tool",
        ]);

        await call(setup_, "plan_update", { plan: "foo", task: "t1", status: "cancelled", note: "superseded" });
        assert.deepEqual(view(setup_, "plan_list", await call(setup_, "plan_list", { plan: "foo" })), [
            "",
            "✗ t1 render the widget",
            "○ t2 wire the tool · dependsOn t1",
        ]);
    });
});

describe("errors", () => {
    it("falls back to the content text in the error color", () => {
        const setup_ = setup(project());
        const result = { content: [{ type: "text", text: "Plan foo has no task t9." }], details: undefined };

        assert.deepEqual(view(setup_, "plan_get", result, false, true), ["", "✗ Plan foo has no task t9."]);
        assert.deepEqual(view(setup_, "plan_update", result, false, true), ["", "✗ Plan foo has no task t9."]);
        assert.deepEqual(view(setup_, "plan_task", result, false, true), ["", "✗ Plan foo has no task t9."]);
        assert.deepEqual(view(setup_, "plan_list", result, false, true), ["", "✗ Plan foo has no task t9."]);
        assert.deepEqual(view(setup_, "plan", result, false, true), ["", "✗ Plan foo has no task t9."]);
    });
});

/** The call row as plain text: TruncatedText and Text pad every row to the width. */
function header(setup_: Setup, tool: string, args: any, expanded = false): string[] {
    const component = setup_.tools[tool]!.renderCall(args, theme, { ...context, expanded });
    return component.render(100).map((line: string) => strip(line).trimEnd());
}

describe("call headers", () => {
    it("plan: the plan id and title, then the goal and detail as markdown", () => {
        const setup_ = setup(project());
        const args = {
            plan: "foo",
            title: "ship the widget",
            goal: "the widget ships when `Foo.bar` returns",
            detail: "## Current behaviour\nsrc/widget.ts renders nothing yet\n\n## Design\nreuse the seam",
        };
        const lines = [
            "plan foo ship the widget",
            "",
            "the widget ships when Foo.bar returns",
            "",
            "Current behaviour",
            "",
            "src/widget.ts renders nothing yet",
            "",
            "Design",
            "",
            "reuse the seam",
        ];

        assert.deepEqual(header(setup_, "plan", args), lines);
        assert.deepEqual(header(setup_, "plan", args, true), lines);
        assert.ok(!lines.some((line) => line.includes("`")), "the code span renders without backticks");
    });

    it("plan_task: the id and title, then its goal, brief, blockers and status", () => {
        const setup_ = setup(project());
        const args = { plan: "foo", ...task(), dependsOn: ["t1"], status: "in_progress" };
        const lines = [
            "plan_task foo render the widget",
            "",
            "npm test -- widget: 1 passed",
            "",
            "src/widget.ts",
            "",
            "dependsOn t1",
            "",
            "in_progress",
        ];

        assert.deepEqual(header(setup_, "plan_task", args), lines);
        assert.deepEqual(header(setup_, "plan_task", args, true), lines);
    });

    it("plan_update: the task and its status on the header, the whole note under it", () => {
        const setup_ = setup(project());
        const args = {
            plan: "foo",
            task: "t1",
            status: "completed",
            note: "npm test -- packages/pi-plan: 51 passed\n51 passed\n0 failed",
        };
        const lines = [
            "plan_update foo t1 completed",
            "",
            "npm test -- packages/pi-plan: 51 passed",
            "51 passed",
            "0 failed",
        ];

        assert.deepEqual(header(setup_, "plan_update", args), lines);
        assert.deepEqual(header(setup_, "plan_update", args, true), lines);
    });

    it("plan_update: an edited task's new fields under the header", () => {
        const setup_ = setup(project());
        const args = {
            plan: "foo",
            task: "t2",
            title: "wire the seam",
            goal: "npm test -- seam: 1 passed",
            detail: "src/seam.ts",
            dependsOn: ["t1"],
            status: "in_progress",
        };
        const lines = [
            "plan_update foo t2 wire the seam in_progress",
            "",
            "npm test -- seam: 1 passed",
            "",
            "src/seam.ts",
            "",
            "dependsOn t1",
        ];

        assert.deepEqual(header(setup_, "plan_update", args), lines);
        assert.deepEqual(header(setup_, "plan_update", args, true), lines);
    });

    it("caps the body at ten rows and matches pi's expand hint", () => {
        const setup_ = setup(project());
        const note = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n");
        const args = { plan: "foo", task: "t1", note };

        const collapsed = header(setup_, "plan_update", args);
        const expanded = header(setup_, "plan_update", args, true);

        assert.equal(collapsed.length, 13);
        assert.equal(collapsed.at(-1), "... (2 more lines, to expand)");
        assert.equal(expanded.length, 14);
        assert.equal(expanded.at(-1), "line 12");
    });

    it("plan_get: the plan id and the task it reads", () => {
        const setup_ = setup(project());

        assert.deepEqual(header(setup_, "plan_get", { plan: "foo", task: "t2" }), ["plan_get foo t2"]);
    });
    it("plan_list: the plan it drills into, or nothing for every plan", () => {
        const setup_ = setup(project());

        assert.deepEqual(header(setup_, "plan_list", { plan: "foo" }), ["plan_list foo"]);
        assert.deepEqual(header(setup_, "plan_list", {}), ["plan_list"]);
        assert.deepEqual(header(setup_, "plan_list", { plan: "null" }), ["plan_list"]);
    });

    it("drops the literal null a strict model sends for an omitted optional", () => {
        const setup_ = setup(project());

        assert.deepEqual(header(setup_, "plan_update", { plan: "foo", task: "null", note: "null" }), [
            "plan_update foo",
        ]);
        assert.deepEqual(header(setup_, "plan_get", { plan: "foo", task: "null" }), ["plan_get foo"]);
    });
});

describe("resultView", () => {
    // pi renders every component every frame, so a view keeps its rows until the width changes.
    it("reuses a frame's rows until the width changes", async () => {
        const setup_ = setup(project());
        await call(setup_, "plan", plan);
        const result = await call(setup_, "plan_task", { plan: "foo", ...task() });
        const component = setup_.tools.plan_task!.renderResult(result, { expanded: false, isPartial: false }, theme, {
            ...context,
            expanded: false,
        });
        const frame = component.render(100);
        assert.equal(component.render(100), frame, "the second frame rendered the rows again");
        assert.notEqual(component.render(80), frame, "a narrower width re-wrapped them");
    });
});
