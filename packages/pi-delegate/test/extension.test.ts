import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterAll, describe, it } from "vitest";
import { COLLAPSED_LINES } from "@deathbeam/pi-shared";
import { baseCtx, cleanup, keyHint, registerExtension, setSettings, tempGitRepo, themeStub } from "./helpers.ts";

const { theme, colored } = themeStub();
const argv = process.argv;

afterAll(() => {
    process.argv = argv;
    cleanup();
});

describe("registration", () => {
    it("registers the delegate tools and its TUI command", async () => {
        const app = registerExtension();
        assert.deepEqual(app.tools.map((tool) => tool.name).sort(), [
            "delegate",
            "delegate_apply",
            "delegate_cancel",
            "delegate_discard",
            "delegate_list",
            "delegate_steer",
        ]);
        assert.equal(typeof app.renderReport, "function", "no renderer for delegate reports");
        // The command is TUI-only; an empty session should explain why there is no view.
        let notice: string | undefined;
        await app.inspect.handler("", { mode: "tui", ui: { notify: (message: string) => (notice = message) } });
        assert.match(notice!, /No delegates/);
    });

    // The roster lives in the system prompt, so an agent file added mid-session shows up on the next turn.
    it("describes the available agents with their model alias", () => {
        const handlers: Record<string, any> = {};
        registerExtension({ activeTools: ["read", "delegate"], on: (event, handler) => (handlers[event] = handler) });
        const prompt: any = { messageType: "user", systemPromptOptions: { sections: {} } };
        handlers.before_agent_start(prompt, baseCtx);
        const roster = prompt.systemPromptOptions.sections.agents;
        assert.match(roster, /^Available agents for the delegate tool:$/m, "roster heading missing");
        // User agent dirs can override bundled agents, so check the alias format rather than one agent.
        assert.match(roster, /^- \S+: .*\n  model: /m, "agent list with model line missing");
        assert.match(
            roster,
            /explorer: .*\n  model: [^;]+; tools: read, grep, find, ls, bash$/m,
            "bundled agent tools missing",
        );
    });

    // A child runs without the delegation tools, so the roster would only cost it context.
    it("gives no roster to a session that cannot delegate", () => {
        const handlers: Record<string, any> = {};
        registerExtension({ activeTools: ["read"], on: (event, handler) => (handlers[event] = handler) });
        const prompt: any = { messageType: "user", systemPromptOptions: { sections: {} } };
        handlers.before_agent_start(prompt, baseCtx);
        assert.equal(prompt.systemPromptOptions.sections.agents, undefined);
    });
    it("lists the model aliases the config and the loaded agents name", () => {
        const handlers: Record<string, any> = {};
        const app = registerExtension({
            activeTools: ["delegate"],
            on: (event, handler) => (handlers[event] = handler),
        });
        const prompt: any = { messageType: "user", systemPromptOptions: { sections: {} } };
        handlers.before_agent_start(prompt, baseCtx);
        const roster = prompt.systemPromptOptions.sections.agents;
        for (const alias of ["cheap", "balanced", "strong"])
            assert.match(roster, new RegExp(`\\b${alias}\\b`), `model alias ${alias} missing`);
        assert.match(roster, /Model aliases \(accepted by the `model` parameter\): /);
        for (const tool of ["delegate", "delegate_steer"]) {
            const description = app.tool(tool).parameters.properties.model.description as string;
            assert.match(description, /Model alias \(listed under Available agents\)/, tool);
            assert.match(description, /provider\/model id/, tool);
        }
        assert.match(app.tool("delegate").parameters.properties.agent.description, /"Available agents" list/);
        assert.match(
            app.tool("delegate_steer").parameters.properties.model.description,
            /A running job switches live\./,
        );
    });

    // An unset alias silently uses the session model, so session start names it, not every delegate call.
    it("warns once per unset agent alias on session start", () => {
        setSettings({ delegate: { models: { cheap: "anthropic/h" } } });
        try {
            const handlers: Record<string, any> = {};
            registerExtension({ on: (event, handler) => (handlers[event] = handler) });
            const notices: string[] = [];
            const ctx = { ...baseCtx, hasUI: true, ui: { notify: (message: string) => notices.push(message) } };
            handlers.session_start({}, { ...ctx, sessionManager: { getBranch: () => [] } });
            // worker and reviewer share an alias each with another agent; both warn once.
            assert.equal(notices.length, 2);
            assert.ok(notices.some((notice) => /"balanced"/.test(notice)));
            assert.ok(notices.some((notice) => /"strong"/.test(notice)));
            assert.ok(notices.every((notice) => !/"cheap"/.test(notice)));
        } finally {
            setSettings({});
        }
    });

    // The model must learn from the tool description that steering continues or redirects any job.
    it("tells the model how to steer and how to behave around delegates", () => {
        const app = registerExtension();
        const delegate = app.tool("delegate");
        assert.match(delegate.description, /follow up on or redirect an existing job, see delegate_steer/);
        const guidelines = delegate.promptGuidelines.join("\n");
        assert.match(guidelines, /You are the orchestrator/);
        assert.match(guidelines, /stay outside running delegates' scopes/);
        assert.match(guidelines, /read every required report/);
        assert.match(guidelines, /end your turn with a brief waiting status/);
    });

    it("makes the model pass the matching skills to the delegate", () => {
        const app = registerExtension();
        const delegate = app.tool("delegate");
        const guidelines = delegate.promptGuidelines.join("\n");
        assert.match(delegate.parameters.properties.task.description, /Self-contained brief/);
        assert.match(guidelines, /`skills` for every skill whose description covers any part of the task/);
        assert.match(guidelines, /`tools` for every tool the task names that the agent's own tools omit/);
        assert.match(guidelines, /When unsure, pass it/);
        assert.match(guidelines, /instead of restating its rules in the task/);
        const skills = delegate.parameters.properties.skills;
        assert.ok(skills, "delegate has no skills parameter");
        assert.match(skills.description, /the delegate reads these first/);
    });

    it("takes no discard flag on delegate_apply", () => {
        const app = registerExtension();
        assert.equal("discard" in app.tool("delegate_apply").parameters.properties, false);
    });
});

describe("exploration nudges", () => {
    // Drift reminder: only the orchestrating session, at 5 then 10 direct calls, and a delegate call resets it.
    const nudged = (activeTools: string[]) => {
        const handlers: Record<string, (payload: any, ctx: any) => void> = {};
        const app = registerExtension({ activeTools, on: (event, handler) => (handlers[event] = handler) });
        return {
            reminders: app.messages,
            prompt: () =>
                handlers.before_agent_start({ messageType: "user", systemPromptOptions: { sections: {} } }, baseCtx),
            customRun: () =>
                handlers.before_agent_start({ messageType: "custom", systemPromptOptions: { sections: {} } }, baseCtx),
            call: (toolName: string, parentToolCallId?: string) =>
                handlers.tool_result({ toolName, parentToolCallId }, baseCtx),
        };
    };

    it("reminds the orchestrator at 5 and 10 direct calls, reset by a delegate call", () => {
        const parent = nudged(["read", "delegate"]);
        for (const tool of ["grep", "grep", "read", "edit", "ls"]) parent.call(tool);
        assert.equal(parent.reminders.length, 0, "edits are not exploration");
        parent.call("bash");
        assert.equal(parent.reminders.length, 1);
        assert.equal(parent.reminders[0].message.display, false);
        assert.deepEqual(parent.reminders[0].options, { deliverAs: "steer" });
        assert.match(parent.reminders[0].message.content, /5 direct exploration calls/);
        assert.match(parent.reminders[0].message.content, /Unless the user asked you to do the work yourself/);
        for (let i = 0; i < 4; i++) parent.call("read");
        assert.equal(parent.reminders.length, 1, "the second reminder waits for 10 calls");
        parent.call("read");
        assert.equal(parent.reminders.length, 2);
        parent.call("delegate");
        for (let i = 0; i < 5; i++) parent.call("read");
        assert.equal(parent.reminders.length, 3, "a delegate call resets the count");
    });

    it("never nudges a session that cannot delegate", () => {
        const childSession = nudged(["read"]);
        for (let i = 0; i < 10; i++) childSession.call("read");
        assert.equal(childSession.reminders.length, 0, "children cannot delegate, so they are never nudged");
    });

    it("ignores script-issued calls and resets on a user prompt", () => {
        const scripted = nudged(["delegate"]);
        for (let i = 0; i < 10; i++) scripted.call("grep", "codemode-call");
        assert.equal(scripted.reminders.length, 0, "calls a script issued are not the model's own steps");
        for (let i = 0; i < 4; i++) scripted.call("read");
        scripted.prompt();
        scripted.call("read");
        assert.equal(scripted.reminders.length, 0, "a new prompt resets the count");
        // One call already landed after the reset; three more reach the fifth, so only a reset here hides the nudge.
        for (let i = 0; i < 3; i++) scripted.call("read");
        scripted.customRun();
        scripted.call("read");
        assert.equal(scripted.reminders.length, 1, "a triggered custom message does not reset the count");
    });
});

describe("delegate launch without a CLI entrypoint", () => {
    // Missing CLI argv must fail before spawning a child.
    it("fails before spawning", async () => {
        const app = registerExtension();
        process.argv = [argv[0]];
        try {
            await assert.rejects(
                app
                    .tool("delegate")
                    .execute(
                        "call",
                        { agent: "explorer", description: "find callers", task: "trace it" },
                        undefined,
                        () => {},
                        baseCtx,
                    ),
                /CLI entrypoint/,
            );
        } finally {
            process.argv = argv;
        }
    });

    // A launch that cannot spawn must not leave an isolated clone behind.
    it("leaves no clone behind", async () => {
        const app = registerExtension();
        const repo = tempGitRepo({ "seed.txt": "seed\n" });
        try {
            process.argv = [argv[0]];
            try {
                await assert.rejects(
                    app
                        .tool("delegate")
                        .execute(
                            "call",
                            { agent: "explorer", description: "leak", task: "trace it", isolated: true },
                            undefined,
                            () => {},
                            { ...baseCtx, cwd: repo.dir },
                        ),
                    /CLI entrypoint/,
                );
            } finally {
                process.argv = argv;
            }
            assert.equal(existsSync(join(repo.dir, ".pi", "worktrees")), false, "failed launch left a clone behind");
        } finally {
            repo.remove();
        }
    });
});

describe("tool renderers", () => {
    // delegate_list keeps Pi's default call line; delegate_cancel and delegate_discard also keep Pi's default result
    // rendering. The rest use compact call headers and keep failures visible.
    const defaultResultTools = new Set(["delegate_cancel", "delegate_discard"]);

    it("renders every tool call header and keeps failures visible", () => {
        const app = registerExtension();
        for (const tool of app.tools) {
            if (tool.name !== "delegate_list") {
                assert.equal(typeof tool.renderCall, "function", `${tool.name} has no call renderer`);
                const partial = tool.renderCall({}, theme, { expanded: false, argsComplete: false }).render(80);
                assert.ok(stripVTControlCharacters(partial[0]).trim().startsWith(tool.name));
                assert.doesNotMatch(partial.join("\n"), /undefined/);
            }
            if (defaultResultTools.has(tool.name)) {
                assert.equal(tool.renderResult, undefined, `${tool.name} should inherit Pi's default result rendering`);
                continue;
            }
            assert.equal(typeof tool.renderResult, "function", `${tool.name} has no result renderer`);
            colored.length = 0;
            const failure = tool.renderResult(
                { content: [{ type: "text", text: "Specific failure" }], details: undefined },
                { expanded: false },
                theme,
                { isError: true },
            );
            assert.match(failure.render(80).join("\n"), /Specific failure/);
            assert.match(failure.render(80).join("\n"), /✗/, "thrown errors must show the failure mark");
            assert.ok(colored.some(([color, text]) => color === "error" && text.includes("Specific failure")));
            colored.length = 0;
            const fallback = tool.renderResult(
                { content: [{ type: "text", text: "Plain result" }], details: undefined },
                { expanded: false },
                theme,
                { isError: false, keyHint },
            );
            assert.match(fallback.render(80).join("\n"), /Plain result/);
            assert.ok(colored.some(([color, text]) => color === "toolOutput" && text.includes("Plain result")));
        }
    });

    // A delegate's diff and a child's failure text reach the parent's chat through these cards; neither may arrive
    // as control codes.
    it("strips control sequences from applied diffs and failure text", () => {
        const app = registerExtension();
        const apply = app
            .tool("delegate_apply")
            .renderResult(
                { content: [], details: { id: "a1b2c3d4", agent: "worker", diff: "@@ -1 +1 @@\n-old\r\n+new\x1b[J" } },
                { expanded: true },
                theme,
                { isError: false, keyHint },
            )
            .render(80)
            .join("\n");
        assert.match(apply, /new/, "the diff lost its added line");
        assert.doesNotMatch(apply, /\x1b\[J|\r/, "the applied diff carried a control sequence");
        const report = (details: Record<string, unknown>) =>
            app.renderReport({ details }, { expanded: false }, theme).render(80).join("\n");
        const failed = report({ id: "a1b2c3d4", agent: "worker", error: "boom\x1b[2J" });
        assert.match(failed, /boom/, "the report lost its error");
        assert.doesNotMatch(failed, /\x1b\[2J/, "the report's error carried a control sequence");
        const fallback = app
            .tool("delegate")
            .renderResult(
                { content: [{ type: "text", text: "Specific\x1b[J failure" }], details: undefined },
                { expanded: false },
                theme,
                { isError: true },
            )
            .render(80)
            .join("\n");
        assert.match(fallback, /Specific failure/, "the fallback lost its message");
        assert.doesNotMatch(fallback, /\x1b\[J/, "the fallback carried a control sequence");
    });

    // Collapse after wrapping: a long single-line message must not become an unbounded tool card.
    it("caps the collapsed call preview and expands it", () => {
        const app = registerExtension();
        const longPayload = "START-OF-PAYLOAD " + "漢🙂 words ".repeat(600) + " END-OF-PAYLOAD";
        for (const name of ["delegate", "delegate_steer"]) {
            const tool = app.tool(name);
            const args = {
                agent: "worker",
                id: "deadbeef",
                description: "Short description",
                task: longPayload,
                message: longPayload,
            };
            const collapsed = tool.renderCall(args, theme, { expanded: false, keyHint });
            for (const width of [32, 80, 120]) {
                const rows = collapsed.render(width);
                const plain = rows.map(stripVTControlCharacters);
                assert.ok(rows.length <= COLLAPSED_LINES + 3, `${name} preview grew past its visual line cap`);
                assert.ok(
                    rows.every((row: string) => visibleWidth(row) <= width),
                    `${name} overflowed ${width} columns`,
                );
                assert.match(
                    plain[0],
                    new RegExp(name === "delegate" ? "^delegate worker" : "^delegate_steer deadbeef"),
                );
                assert.doesNotMatch(plain[0], /START-OF-PAYLOAD/);
                if (name === "delegate" && width === 120)
                    assert.match(plain[0], /Short description/, "launch summary missing from header");
                assert.equal(plain[1].trim(), "", "payload needs a separator below the header");
                assert.match(plain.join("\n"), /START-OF-PAYLOAD/);
                assert.doesNotMatch(plain.join("\n"), /END-OF-PAYLOAD/);
            }
            assert.match(collapsed.render(120).join("\n"), /more lines.*to expand/);
            collapsed.invalidate();
            const expanded = tool.renderCall(args, theme, { expanded: true, keyHint }).render(80);
            assert.match(expanded.join("\n"), /END-OF-PAYLOAD/);
            assert.ok(expanded.length > COLLAPSED_LINES + 3);
            assert.ok(expanded.every((row: string) => visibleWidth(row) <= 80));
            assert.doesNotMatch(expanded.join("\n"), /more lines.*to expand/);
            const indented = "Payload:\n\n    keep indentation";
            const preserved = tool
                .renderCall({ ...args, description: "", task: indented, message: indented }, theme, {
                    expanded: true,
                    keyHint,
                })
                .render(80);
            // Markdown draws an indented line as a code block, which keeps its spacing.
            assert.ok(
                preserved.some((row: string) => stripVTControlCharacters(row) === "  keep indentation"),
                `${name} lost the payload's code block`,
            );
            const blank = tool
                .renderCall({ ...args, description: "", task: " \n ", message: " \n " }, theme, {
                    expanded: true,
                    keyHint,
                })
                .render(80);
            assert.equal(blank.length, 1, `${name} rendered blank payload rows`);
        }
    });
});
