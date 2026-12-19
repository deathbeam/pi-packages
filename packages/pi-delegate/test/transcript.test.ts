import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import { sessionMessages } from "../src/child.ts";
import { History, registerInspector, Transcript } from "../src/inspector.ts";
import { createJobStore } from "../src/store.ts";
import { cleanup, jobEntry, sessionDir, themeStub } from "./helpers.ts";

const { theme, colored, backgrounds } = themeStub();

beforeAll(() => mkdirSync(sessionDir, { recursive: true }));
afterAll(cleanup);

describe("History", () => {
    // The inspector windows the transcript: a warm cache never renders an offscreen row again.
    it("measures every row once and renders only the window", () => {
        const history = new History();
        const rendered: number[] = [];
        const row = (index: number) => ({
            render: () => {
                rendered.push(index);
                return [`row ${index}`];
            },
            invalidate() {},
        });
        for (let i = 0; i < 100; i++) history.add(row(i));
        const firstFrame = history.window(80, undefined, 10);
        assert.equal(firstFrame.total, 100);
        assert.deepEqual(
            firstFrame.lines,
            Array.from({ length: 10 }, (_, i) => `row ${90 + i}`),
        );
        assert.equal(rendered.length, 100, "the first frame must measure every row once");
        rendered.length = 0;
        const scrolled = history.window(80, 40, 10);
        assert.deepEqual(
            scrolled.lines,
            Array.from({ length: 10 }, (_, i) => `row ${40 + i}`),
        );
        assert.deepEqual(rendered, [], "a warm cache must not render offscreen rows");
        // A new row only renders itself.
        history.add(row(100));
        assert.deepEqual(history.window(80, undefined, 10).lines, [
            ...Array.from({ length: 9 }, (_, i) => `row ${91 + i}`),
            "row 100",
        ]);
        assert.deepEqual(rendered, [100]);
        // A width change re-renders rows once, lazily.
        rendered.length = 0;
        history.window(40, undefined, 10);
        assert.equal(rendered.length, 101);
    });
});

describe("Transcript", () => {
    // A restored compacted transcript explains itself instead of starting mid-conversation.
    it("shows compaction summaries and hides display: false messages", () => {
        let expanded = false;
        const transcript = new Transcript(theme, () => expanded);
        const restoredJob = jobEntry("compacted1", "done");
        restoredJob.messages.push({
            role: "compactionSummary",
            summary: "Earlier work summarized.",
            tokensBefore: 1,
            timestamp: 1,
        });
        restoredJob.messages.push({
            role: "custom",
            customType: "archive-memory",
            content: "Recent sessions in this project",
            display: false,
            timestamp: 2,
        });
        transcript.sync(restoredJob.messages as any);
        const restoredText = transcript.window(80, undefined, 20).lines.join("\n");
        assert.match(restoredText, /Compacted from 1 tokens/);
        assert.doesNotMatch(restoredText, /Earlier work summarized/, "collapsed like pi's chat");
        expanded = true;
        transcript.invalidate();
        assert.match(transcript.window(80, undefined, 20).lines.join("\n"), /Earlier work summarized\./);
        assert.doesNotMatch(restoredText, /Recent sessions/, "display: false messages stay hidden like in pi's chat");
    });

    // A nested delegate's report is a custom message: pi's chat draws it as markdown in a tinted box.
    it("draws custom messages as markdown in a tinted box", () => {
        const custom = new Transcript(theme);
        custom.sync([
            { role: "custom", customType: "delegate-result", content: "## Report\nline one\nline two", timestamp: 1 },
        ] as any);
        backgrounds.length = 0;
        const rows = custom.window(40, undefined, 20).lines;
        assert.ok(rows.some((row) => row.includes("line one")));
        assert.ok(
            rows.some((row) => row.includes("line two")),
            "hard breaks keep each line on its own row",
        );
        assert.deepEqual([...new Set(backgrounds)], ["customMessageBg"]);
        assert.ok(
            rows.every((row) => visibleWidth(row) <= 40),
            "the report must fit the pane width",
        );
    });

    // pi's chat components prefix their first and last lines with OSC 133 prompt markers. After the sidebar the
    // terminal would read one as a new shell prompt, so the history cache strips them.
    it("strips OSC 133 prompt markers", () => {
        const marked = new Transcript(theme);
        marked.sync([
            { role: "user", content: "hello there", timestamp: 1 },
            { role: "assistant", content: [{ type: "text", text: "hi back" }], timestamp: 2 },
        ] as any);
        const markedLines = marked.window(80, undefined, 20).lines;
        assert.ok(
            markedLines.some((line) => line.includes("hello there")),
            "user message missing from the transcript",
        );
        assert.ok(
            markedLines.some((line) => line.includes("hi back")),
            "assistant message missing from the transcript",
        );
        assert.doesNotMatch(markedLines.join("\n"), /\x1b\]133;/, "OSC 133 prompt markers reached the overlay");
    });

    // A finished job swaps its live message array for the session file's. The transcript rebuilds from the new
    // array instead of appending to the old count, so the reloaded transcript replaces the live one.
    it("replaces the live transcript with the reloaded session", () => {
        writeFileSync(
            join(sessionDir, "2026-01-01T00-00-00-000Z_delegate-swap1.jsonl"),
            `${JSON.stringify({ type: "session", id: "delegate-swap1" })}\n${JSON.stringify({
                type: "message",
                message: { role: "user", content: "live task" },
            })}\n${JSON.stringify({
                type: "message",
                message: { role: "assistant", content: [{ type: "text", text: "live answer" }] },
            })}\n${JSON.stringify({
                type: "message",
                message: { role: "user", content: "steer after" },
            })}\n`,
        );
        const liveMessages = [
            { role: "user", content: "live task", timestamp: 1 },
            { role: "assistant", content: [{ type: "text", text: "live answer" }], timestamp: 2 },
            { role: "assistant", content: [{ type: "text", text: "live tail" }], timestamp: 3 },
        ];
        const swapped = new Transcript(theme);
        swapped.sync(liveMessages as any);
        assert.match(swapped.window(80, undefined, 20).lines.join("\n"), /live tail/);
        const reloaded = sessionMessages(sessionDir, "swap1");
        assert.equal(reloaded.length, 3, "the seeded session file did not reload its messages");
        swapped.sync(reloaded);
        const swappedText = swapped.window(80, undefined, 20).lines.join("\n");
        assert.match(swappedText, /steer after/, "the reloaded transcript kept the stale live messages");
        assert.doesNotMatch(swappedText, /live tail/, "the reloaded transcript kept the stale live messages");
        assert.equal(swappedText.match(/live answer/g)?.length, 1, "the reloaded transcript duplicated its messages");
        assert.equal(swappedText.match(/live task/g)?.length, 1, "the reloaded transcript duplicated its messages");
    });

    // A warm scroll step renders no component, however long the transcript is.
    it("renders nothing on a warm scroll step", () => {
        const assistantRenders: number[] = [];
        const renderAssistant = AssistantMessageComponent.prototype.render;
        AssistantMessageComponent.prototype.render = function (this: any, width: number) {
            assistantRenders.push(width);
            return renderAssistant.call(this, width);
        };
        try {
            for (const count of [4, 400]) {
                const long = new Transcript(theme);
                long.sync(
                    Array.from({ length: count }, (_, i) => ({
                        role: "assistant",
                        content: [{ type: "text", text: `message ${i}` }],
                        timestamp: i,
                    })) as any,
                );
                long.window(80, undefined, 10);
                assistantRenders.length = 0;
                for (let i = 0; i < 5; i++) long.window(80, count + i, 10);
                assert.deepEqual(
                    assistantRenders,
                    [],
                    `a warm scroll step rendered ${assistantRenders.length} of ${count} messages`,
                );
            }
        } finally {
            AssistantMessageComponent.prototype.render = renderAssistant;
        }
    });
});

describe("tool call rows", () => {
    // Tool calls render as compact pi-style boxes: a call row and a result row, never JSON args.
    const toolCall: any = {
        role: "assistant",
        content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "src/foo.ts" } }],
        timestamp: 1,
    };
    const toolResult = (text: string, isError = false): any => ({
        role: "toolResult",
        toolCallId: "t1",
        toolName: "read",
        content: [{ type: "text", text }],
        isError,
        timestamp: 2,
    });

    it("renders a compact call and result row", () => {
        const toolTranscript = new Transcript(theme);
        toolTranscript.sync([toolCall, toolResult("const a = 1;\nsecond line")]);
        backgrounds.length = 0;
        const [spacer, ...toolRows] = toolTranscript.window(60, undefined, 20).lines;
        assert.equal(spacer, "", "a tool box is spaced from the previous row like pi's");
        assert.equal(toolRows.length, 4, "a tool box pads a call row and a result row like pi's");
        assert.match(toolRows[1], /^ read src\/foo\.ts\s*$/);
        assert.match(toolRows[2], /↳ const a = 1;\s*$/);
        assert.doesNotMatch(toolRows.join("\n"), /second line|"path"/, "tool rows must not dump args or output");
        assert.ok(
            toolRows.every((line) => visibleWidth(line) === 60),
            "tool rows must fill the pane width",
        );
        assert.deepEqual(
            [...new Set(backgrounds)],
            ["toolSuccessBg"],
            "a finished tool call uses pi's success background",
        );
    });

    // A captured result can carry terminal control sequences; the terminal would execute them and erase the screen.
    it("strips the control sequences a captured result carries", () => {
        let expanded = false;
        const captured = new Transcript(theme, () => expanded);
        captured.sync([toolCall, toolResult("\x1b[J\x1b[3F\r\n\x1b[K[\x1b[32m✓0\x1b[m\r\nlast")]);
        const rows = () => captured.window(80, undefined, 20).lines.join("\n");
        assert.match(rows(), /↳ \[✓0/, "the preview lost the result's first line");
        expanded = true;
        captured.invalidate();
        assert.match(rows(), /✓0[\s\S]*last/, "the expanded output lost a line");
        assert.doesNotMatch(
            rows(),
            /\x1b\[J|\x1b\[3F|\x1b\[K|\x1b\[32m|\x1b\[m|\r/,
            "a control sequence reached the terminal",
        );
    });

    // A finished tool with empty output still counts as finished: the result arrived, its preview is empty.
    it("treats an empty result as finished", () => {
        const silent = new Transcript(theme);
        silent.sync([toolCall, toolResult("")]);
        backgrounds.length = 0;
        silent.window(60, undefined, 20);
        assert.deepEqual([...new Set(backgrounds)], ["toolSuccessBg"], "a finished tool with no output stayed pending");
    });

    // A result still pending keeps pi's pending background, and a failure turns the box red.
    it("marks pending and failed tool calls", () => {
        const pending = new Transcript(theme);
        pending.sync([toolCall]);
        backgrounds.length = 0;
        pending.window(60, undefined, 20);
        assert.deepEqual(
            [...new Set(backgrounds)],
            ["toolPendingBg"],
            "a running tool call uses pi's pending background",
        );
        const failed = new Transcript(theme);
        failed.sync([toolCall, toolResult("boom", true)]);
        backgrounds.length = 0;
        colored.length = 0;
        failed.window(60, undefined, 20);
        assert.deepEqual([...new Set(backgrounds)], ["toolErrorBg"], "a failed tool call uses pi's error background");
        assert.ok(
            colored.some(([color, text]) => color === "error" && text === "boom"),
            "a failed result must render in the error color",
        );
    });

    // A pending call has no output yet, so expanding it shows the whole input the collapsed row truncates.
    it("shows the full input of a pending call when expanded", () => {
        let expanded = false;
        const running = new Transcript(theme, () => expanded);
        running.sync([
            {
                role: "assistant",
                content: [
                    {
                        type: "toolCall",
                        id: "b1",
                        name: "bash",
                        arguments: { command: "echo one\necho two\necho three" },
                    },
                ],
                timestamp: 1,
            },
        ] as any);
        const collapsed = running.window(80, undefined, 20).lines.join("\n");
        assert.match(collapsed, /echo one/, "the call row lost the command's first line");
        assert.doesNotMatch(collapsed, /echo two/, "the collapsed row showed more than the first line");
        expanded = true;
        running.invalidate();
        const shown = running.window(80, undefined, 20).lines.join("\n");
        assert.match(shown, /echo one/);
        assert.equal(
            shown.split("echo one").length - 1,
            1,
            "expanding a pending call duplicated the command's first line",
        );
        assert.match(shown, /echo two/, "expanding a pending call hid the command's second line");
        assert.match(shown, /echo three/, "expanding a pending call hid the command's third line");
    });

    // A finished call expands the same way: the whole command first, then the output it already showed expanded.
    it("shows a finished call's whole command followed by its output when expanded", () => {
        let expanded = false;
        const finished = new Transcript(theme, () => expanded);
        finished.sync([
            {
                role: "assistant",
                content: [
                    {
                        type: "toolCall",
                        id: "b1",
                        name: "bash",
                        arguments: { command: "echo one\necho two\necho three" },
                    },
                ],
                timestamp: 1,
            },
            {
                role: "toolResult",
                toolCallId: "b1",
                toolName: "bash",
                content: [{ type: "text", text: "done output\nsecond output" }],
                isError: false,
                timestamp: 2,
            },
        ] as any);
        const collapsed = finished.window(80, undefined, 20).lines.join("\n");
        assert.match(collapsed, /echo one/, "the call row lost the command's first line");
        assert.doesNotMatch(collapsed, /echo two/, "the collapsed row showed more than the first line");
        assert.doesNotMatch(collapsed, /echo three/, "the collapsed row showed more than the first line");
        assert.match(collapsed, /done output/, "the collapsed row lost the result preview");
        assert.doesNotMatch(collapsed, /second output/, "the collapsed row showed the full output");
        expanded = true;
        finished.invalidate();
        const shown = finished.window(80, undefined, 20).lines.join("\n");
        assert.equal(
            shown.split("echo one").length - 1,
            1,
            "expanding a finished call duplicated the command's first line",
        );
        assert.match(shown, /echo two/, "expanding a finished call hid the command's second line");
        assert.match(shown, /echo three/, "expanding a finished call hid the command's third line");
        assert.match(shown, /second output/, "expanding a finished call hid the full output");
        assert.ok(
            shown.indexOf("echo three") < shown.indexOf("done output"),
            "the finished call's output did not follow its command lines",
        );
    });

    it("wraps a long one-line command and output line instead of cutting them when expanded", () => {
        let expanded = false;
        const finished = new Transcript(theme, () => expanded);
        const command = `echo ${"a".repeat(60)} COMMAND-END`;
        const output = `${"b".repeat(60)} OUTPUT-END`;
        finished.sync([
            {
                role: "assistant",
                content: [{ type: "toolCall", id: "b1", name: "bash", arguments: { command } }],
                timestamp: 1,
            },
            {
                role: "toolResult",
                toolCallId: "b1",
                toolName: "bash",
                content: [{ type: "text", text: output }],
                isError: false,
                timestamp: 2,
            },
        ] as any);
        const collapsed = finished.window(40, undefined, 40).lines.join("\n");
        assert.doesNotMatch(collapsed, /COMMAND-END|OUTPUT-END/, "the collapsed row wrapped instead of cutting");
        expanded = true;
        finished.invalidate();
        const shown = finished.window(40, undefined, 40).lines;
        assert.match(shown.join("\n"), /COMMAND-END/, "expanding cut a long command");
        assert.match(shown.join("\n"), /OUTPUT-END/, "expanding cut a long output line");
        assert.ok(
            shown.every((row) => visibleWidth(row) <= 40),
            "an expanded row overflowed the width",
        );
    });
});

describe("delegate inspector", () => {
    // finish() replaces the live job with a history entry whose transcript starts empty, so the open overlay must
    // read the child's session file then; otherwise the selected job falls back to "Waiting for activity…".
    it("shows a job's transcript once it finishes while open", async () => {
        writeFileSync(
            join(sessionDir, "2026-01-01T00-00-00-000Z_delegate-insp1.jsonl"),
            `${JSON.stringify({ type: "session", id: "delegate-insp1" })}\n${JSON.stringify({
                type: "message",
                message: { role: "user", content: "inspect me" },
            })}\n${JSON.stringify({
                type: "message",
                message: { role: "assistant", content: [{ type: "text", text: "finished answer" }] },
            })}\n`,
        );
        const store = createJobStore(() => {});
        const job: any = { ...jobEntry("insp1", "running"), controller: new AbortController() };
        job.messages.push({ role: "user", content: "inspect me", timestamp: 1 });
        store.launch(job);
        const commands: Record<string, any> = {};
        registerInspector(
            { registerCommand: (name: string, options: any) => (commands[name] = options) } as any,
            store,
            sessionDir,
        );
        const keys: any = { matches: () => false, getKeys: () => [] };
        let view: any;
        let closed!: () => void;
        const open = new Promise<void>((resolve) => (closed = resolve));
        const ctx: any = {
            mode: "tui",
            ui: {
                custom: (factory: any) => {
                    view = factory({ terminal: { rows: 20 }, requestRender() {} }, theme, keys, () => {});
                    return open;
                },
            },
        };
        const handler = commands.delegate!.handler("", ctx);
        assert.match(view.render(100).join("\n"), /inspect me/, "the live transcript must render while running");
        assert.ok(store.finish(job, "done"));
        const finished = view.render(100).join("\n");
        assert.match(finished, /inspect me/, "the finished job's reloaded transcript is missing");
        assert.match(finished, /finished answer/, "the finished job's reloaded transcript is missing");
        assert.doesNotMatch(finished, /Waiting for activity/);
        closed();
        await handler;
    });

    it("opens on the job named, errors on an unknown id, and completes ids", async () => {
        const store = createJobStore(() => {});
        for (const [id, description, text] of [
            ["insp1", "first job", "first transcript"],
            ["insp2", "second job", "second transcript"],
        ] as const) {
            const job: any = { ...jobEntry(id, "running", { description }), controller: new AbortController() };
            job.messages.push({ role: "user", content: text, timestamp: 1 });
            store.launch(job);
        }
        const commands: Record<string, any> = {};
        registerInspector(
            { registerCommand: (name: string, options: any) => (commands[name] = options) } as any,
            store,
            sessionDir,
        );
        const keys: any = { matches: () => false, getKeys: () => [] };
        const notices: string[] = [];
        let view: any;
        let customs = 0;
        let close!: () => void;
        const open = new Promise<void>((resolve) => (close = resolve));
        const ctx: any = {
            mode: "tui",
            ui: {
                notify: (message: string) => notices.push(message),
                custom: (factory: any) => {
                    customs++;
                    view = factory({ terminal: { rows: 20 }, requestRender() {} }, theme, keys, () => {});
                    return open;
                },
            },
        };

        const items = await commands.delegate.getArgumentCompletions("");
        assert.deepEqual(
            items.map((item: any) => item.value),
            ["insp1", "insp2"],
        );
        assert.equal(items[1].label, "explorer · second job");
        assert.deepEqual(
            (await commands.delegate.getArgumentCompletions("insp2")).map((item: any) => item.value),
            ["insp2"],
        );

        await commands.delegate.handler("nope", ctx);
        assert.equal(customs, 0);
        assert.deepEqual(notices, ['Unknown delegate job "nope".']);

        const handler = commands.delegate.handler("insp2", ctx);
        const rendered = view.render(100).join("\n");
        assert.match(rendered, /second transcript/, "opened on the named job");
        assert.doesNotMatch(rendered, /first transcript/, "the first job stays unselected");
        close();
        await handler;
    });

    // One job in the named state, Enter wired to \r, the dialog's answers scripted by `answer`.
    function enterHarness(status: string, answer: boolean, extra: Record<string, unknown> = {}) {
        const store = createJobStore(() => {});
        store.launch({ ...jobEntry("insp1", status, extra), controller: new AbortController() } as any);
        const commands: Record<string, any> = {};
        const acted = { cancel: [] as string[], revive: [] as string[] };
        registerInspector(
            { registerCommand: (name: string, options: any) => (commands[name] = options) } as any,
            store,
            sessionDir,
            {
                onCancel: (job: any) => acted.cancel.push(job.id),
                onRevive: (job: any) => acted.revive.push(job.id),
            },
        );
        const keys: any = {
            matches: (data: string, action: string) =>
                (action === "tui.select.confirm" && data === "\r") ||
                (action === "tui.select.cancel" && data === "\x1b"),
            getKeys: (action: string) => (action === "tui.select.confirm" ? ["enter"] : []),
        };
        const asked: [string, string][] = [];
        let view: any;
        let closes = 0;
        let close!: () => void;
        const open = new Promise<void>((resolve) => (close = resolve));
        const ctx: any = {
            mode: "tui",
            ui: {
                confirm: async (title: string, message: string) => (asked.push([title, message]), answer),
                custom: (factory: any) => {
                    view = factory({ terminal: { rows: 20 }, requestRender() {} }, theme, keys, () => {
                        closes++;
                        close();
                    });
                    return open;
                },
            },
        };
        const handler = commands.delegate!.handler("", ctx);
        return {
            acted,
            asked,
            closes: () => closes,
            footer: () => stripVTControlCharacters(view.render(100).at(-1) ?? ""),
            render: () => stripVTControlCharacters(view.render(100).join("\n")),
            // The confirm continuation runs after the overlay closes, so settle a macrotask past it.
            enter: async () => {
                view.handleInput("\r");
                await new Promise((resolve) => setTimeout(resolve, 0));
            },
            shut: async () => {
                view.handleInput("\x1b");
                await handler;
            },
        };
    }

    it("cancels a running job from Enter, after one confirmation", async () => {
        const app = enterHarness("running", true);
        assert.match(app.footer(), /enter cancel/);

        await app.enter();

        assert.equal(app.closes(), 1);
        assert.deepEqual(app.asked, [
            ["Cancel delegate insp1 (explorer)?", "Aborts its session; its transcript and any report so far are kept."],
        ]);
        assert.deepEqual(app.acted.cancel, ["insp1"]);
        assert.deepEqual(app.acted.revive, []);
        await app.shut();
    });

    it("does nothing for a running job when the confirmation is declined", async () => {
        const app = enterHarness("running", false);

        await app.enter();

        assert.equal(app.asked.length, 1);
        assert.deepEqual(app.acted.cancel, []);
        await app.shut();
    });

    it("revives an interrupted job from Enter, after one confirmation", async () => {
        const app = enterHarness("interrupted", true);
        assert.match(app.footer(), /enter revive/);

        await app.enter();

        assert.equal(app.closes(), 1);
        assert.deepEqual(app.asked, [
            ["Revive delegate insp1 (explorer)?", "Continues its session with the same brief, model and tools."],
        ]);
        assert.deepEqual(app.acted.revive, ["insp1"]);
        assert.deepEqual(app.acted.cancel, []);
        await app.shut();
    });

    it("ignores Enter on a finished job: no dialog, no action, no hint", async () => {
        const app = enterHarness("done", true);
        assert.doesNotMatch(app.footer(), /enter (cancel|revive)/);

        await app.enter();

        assert.equal(app.closes(), 0);
        assert.deepEqual(app.asked, []);
        assert.deepEqual(app.acted, { cancel: [], revive: [] });
        await app.shut();
    });

    it("shows idle time in the header of a running job, and not of a finished one", async () => {
        const times = { startedAt: Date.now() - 65000, lastOutputAt: Date.now() - 12000 };
        const running = enterHarness("running", true, times);
        assert.match(running.render(), /· 1m 05s \/ 12s/, "the header lost the running job's idle time");
        await running.shut();
        const finished = enterHarness("done", true, times);
        assert.doesNotMatch(finished.render(), /idle/, "a finished job showed idle time");
        await finished.shut();
    });
});
