import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterAll, beforeAll, describe, it, vi } from "vitest";
import {
    baseCtx,
    cleanup,
    fakePi,
    keyHint,
    overlayHarness,
    registerExtension,
    sessionDir,
    setSettings,
    spawnedChildren,
    spawnedCwds,
    tempGitRepo,
    themeStub,
    withTimeout,
} from "./helpers.ts";

vi.setConfig({ testTimeout: 60000 });

const { theme, colored } = themeStub();
const guidance = "Parent guidance\n\nKeep both paragraphs.";
const longTask =
    "Trace delegates and collect their activity across the workspace.\nReport a detailed note after every step, including all found paths and why they matter. Finish with a final regression signal.";
const argv = process.argv;
let pi: ReturnType<typeof fakePi>;

beforeAll(() => {
    pi = fakePi();
});

afterAll(() => {
    process.argv = argv;
    pi.remove();
    cleanup();
});

/**
 * A fresh extension instance plus a TUI: its own job store, saved entries and report queue, so tests start clean.
 * Every test cancels the jobs it leaves running.
 */
function tuiSession(skills: any[] = [], activeTools?: string[]) {
    const handlers: Record<string, any> = {};
    const app = registerExtension({ activeTools, on: (event, handler) => (handlers[event] = handler) });
    const screen = overlayHarness(theme);
    handlers.before_agent_start({ messageType: "user", systemPromptOptions: { sections: {}, skills } }, baseCtx);
    return {
        ...app,
        ...screen,
        delegate: app.tool("delegate"),
        steer: app.tool("delegate_steer"),
        list: app.tool("delegate_list"),
        cancel: app.tool("delegate_cancel"),
        handlers,
        tuiCtx: { ...baseCtx, mode: "tui", hasUI: true, ui: screen.ui },
    };
}

type TuiSession = ReturnType<typeof tuiSession>;

async function startJob(app: TuiSession, description = "a run", task = "trace it"): Promise<any> {
    return app.delegate.execute("call", { agent: "explorer", description, task }, undefined, () => {}, app.tuiCtx);
}

async function steerJob(app: TuiSession, job: any, message = guidance): Promise<any> {
    return app.steer.execute("call", { id: job.details.id, message });
}

async function findSpawn(sessionId: string): Promise<string[] | undefined> {
    for (let i = 0; i < 300; i++) {
        const spawn = spawnedChildren(pi.dir).find((args) => args.includes(sessionId));
        if (spawn) return spawn;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return undefined;
}

async function cancelJob(app: TuiSession, job: any): Promise<void> {
    await app.cancel.execute("call", { id: job.details.id }, undefined, () => {}, app.tuiCtx);
}

async function childCwd(sessionId: string): Promise<string | undefined> {
    for (let i = 0; i < 300; i++) {
        const spawn = spawnedCwds(pi.dir).find((entry) => entry.sessionId === sessionId);
        if (spawn) return spawn.cwd;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return undefined;
}

/** Adds and commits a non-empty subdirectory so clones carry it. */
function commitSubdir(repo: ReturnType<typeof tempGitRepo>, rel: string): string {
    const dir = join(repo.dir, rel);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    repo.git("add", ".");
    repo.git("commit", "-q", "-m", `add ${rel}`);
    return dir;
}

/** Two steers settle the fake child; returns the report the extension sent to pi. */
async function finishJob(app: TuiSession, job: any, finalMessage = "second"): Promise<any> {
    const report = app.nextMessage();
    await steerJob(app, job, guidance);
    await steerJob(app, job, finalMessage);
    return withTimeout(report);
}

/** Polls until the condition holds, so a wait never races a fixed sleep. */
async function until(check: () => boolean, message: string, ms = 10000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!check()) {
        if (Date.now() > deadline) assert.fail(message);
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

function reportCard(app: TuiSession, entry: any): string {
    return app.renderReport(entry.message, { expanded: false }, theme).render(120).join("\n");
}

describe("launch", () => {
    it("starts the job in the background and renders its widget row", async () => {
        const app = tuiSession();
        const job = await startJob(app, "first run");
        assert.equal(job.details.background, true);
        assert.match(job.content[0].text, /end your turn.*report arrives automatically unless the job is cancelled/i);
        assert.match(job.content[0].text, /Do not call tools just to wait, including no-op bash commands/);
        assert.match(app.state.widgetLines.join("\n"), /1 running · 1 total/);
        assert.match(app.state.widgetLines.join("\n"), new RegExp(`${job.details.id} explorer first run`));
        // The launch entry is written at spawn, before the job produces any output.
        assert.ok(
            app.savedEntries.some((entry) => entry.data?.id === job.details.id && entry.data?.status === "running"),
            "launch entry missing",
        );
        const card = app.delegate.renderResult(job, { expanded: false }, theme, { isError: false, keyHint });
        assert.match(card.render(120).join("\n"), new RegExp(`${job.details.id} explorer started in background`));
        assert.match(card.render(120).join("\n"), /✓/, "background launch missing its call-success mark");
        await cancelJob(app, job);
    });

    it("renders the launch and steer cards without repeating the text", async () => {
        const app = tuiSession();
        const job = await startJob(app, "first run");
        const launch = app.delegate
            .renderCall({ agent: "explorer", description: "first run", task: "trace it" }, theme, {
                expanded: true,
                keyHint,
            })
            .render(120)
            .join("\n");
        const launchResult = app.delegate
            .renderResult(job, { expanded: true }, theme, { isError: false, keyHint })
            .render(120)
            .join("\n");
        assert.match(launchResult, /Model:[\s\S]*Tools:/);
        // Display-only suffix: the session thinking (off) shows on the model, --model stays raw.
        assert.match(job.details.model, /:off$/, "inherited thinking must suffix the model display");
        assert.equal(launch.concat(launchResult).match(/trace it/g)?.length, 1, "launch task shown twice");
        assert.equal(launch.concat(launchResult).match(/first run/g)?.length, 1, "launch description shown twice");
        assert.match(
            app.delegate
                .renderResult(
                    { ...job, content: [{ type: "text", text: "Launch failed" }] },
                    { expanded: false },
                    theme,
                    { isError: true },
                )
                .render(120)
                .join("\n"),
            /Launch failed/,
        );
        const steerArgs = { id: `job ${job.details.id}`, message: guidance };
        const callRows = app.steer
            .renderCall(steerArgs, theme, { expanded: true, keyHint })
            .render(120)
            .map((row: string) => stripVTControlCharacters(row).trimEnd());
        assert.match(callRows[0], new RegExp(`^delegate_steer ${job.details.id} explorer`));
        assert.doesNotMatch(callRows[0], /Parent guidance/);
        assert.match(callRows.slice(1).join("\n"), /Parent guidance\n\s*\nKeep both paragraphs\./);
        const steered = await steerJob(app, job);
        const steerResult = app.steer
            .renderResult(steered, { expanded: true }, theme, { isError: false, keyHint })
            .render(120);
        assert.equal([...callRows, ...steerResult].join("\n").match(/Parent guidance/g)?.length, 1);
        await cancelJob(app, job);
    });

    it("reports the finished job with the child's tool calls", async () => {
        const app = tuiSession();
        const job = await startJob(app, "first run");
        const report = await finishJob(app, job);
        assert.equal(report.message.details.error, undefined);
        assert.equal(report.message.details.toolCalls, 106);
        assert.doesNotMatch(report.message.content, /\b\d+ tool calls?\b/);
        assert.equal(report.message.customType, "delegate-result");
        assert.deepEqual(report.options, { triggerTurn: true, deliverAs: "steer" });
        assert.match(
            stripVTControlCharacters(
                app.steer
                    .renderCall({ id: `job ${job.details.id}`, message: guidance }, theme, {
                        expanded: false,
                        keyHint,
                    })
                    .render(120)[0],
            ),
            new RegExp(`^delegate_steer ${job.details.id} explorer`),
            "finished delegate identity lost from call header",
        );
        assert.match(reportCard(app, report), new RegExp(`✓ ${job.details.id} explorer first run`));
    });

    // A child must never be able to delegate further, whatever tools its agent asks for.
    it("never gives the child the delegate tools", async () => {
        const agentsDir = mkdtempSync(join(tmpdir(), "pi-delegate-agents-"));
        writeFileSync(
            join(agentsDir, "probe.md"),
            "---\nname: probe\ndescription: probe agent\ntools: read, delegate, delegate_steer\n---\nYou probe.\n",
        );
        setSettings({ delegate: { agentDirs: [agentsDir] } });
        try {
            const app = tuiSession();
            const job = await app.delegate.execute(
                "call",
                { agent: "probe", description: "denylist", task: "trace it" },
                undefined,
                () => {},
                app.tuiCtx,
            );
            assert.deepEqual(job.details.tools, ["read"]);
            await cancelJob(app, job);
        } finally {
            setSettings({});
            rmSync(agentsDir, { recursive: true, force: true });
        }
    });

    // The `tools` param adds names the agent file omits; an unknown name fails the launch with no job behind it.
    it("adds the tools the request names and rejects an unknown one", async () => {
        const agentsDir = mkdtempSync(join(tmpdir(), "pi-delegate-agents-"));
        writeFileSync(
            join(agentsDir, "reader.md"),
            "---\nname: reader\ndescription: reader agent\ntools: read\n---\nYou read.\n",
        );
        setSettings({ delegate: { agentDirs: [agentsDir] } });
        try {
            const app = tuiSession([], ["read", "probe_tool", "delegate", "delegate_steer"]);
            const launch = (tools?: unknown) =>
                app.delegate.execute(
                    "call",
                    { agent: "reader", description: "extras", task: "trace it", tools },
                    undefined,
                    () => {},
                    app.tuiCtx,
                );
            const job = await launch(["probe_tool", "read", "delegate_steer"]);
            assert.deepEqual(job.details.tools, ["read", "probe_tool"]);
            await cancelJob(app, job);
            await assert.rejects(launch(["nope"]), /Unknown tools: nope/);
            const list = await app.list.execute("call", {}, undefined, () => {}, app.tuiCtx);
            assert.match(list.content[0].text, /^1 delegates \(0 running\):/m, "the rejected launch left a job");
            // A strict model sends the literal "null" for an omitted optional, so both keep the agent's own list.
            for (const tools of [undefined, "null"]) {
                const plain = await launch(tools);
                assert.deepEqual(plain.details.tools, ["read"]);
                await cancelJob(app, plain);
            }
        } finally {
            setSettings({});
            rmSync(agentsDir, { recursive: true, force: true });
        }
    });

    it("spawns the child on the pinned session with the resolved model and tools", async () => {
        const app = tuiSession();
        const job = await startJob(app);
        // The child writes its argv when it starts, just after execute returns.
        const spawn = await findSpawn(`delegate-${job.details.id}`);
        assert.ok(spawn, "child never spawned");
        const prompt = spawn.find((arg) => arg.includes("The orchestrator wrote your task"));
        assert.ok(prompt, "child missing the delegate prompt");
        assert.match(prompt, /cannot see its conversation/);
        assert.match(prompt, /report self-contained/);
        assert.doesNotMatch(prompt, /end it with findings/);
        assert.match(prompt, /List every file you changed, including through shell commands, formatters or generators/);
        assert.match(prompt, /list each verification command with its result/);
        assert.match(prompt, /name what remains unverified/);
        assert.deepEqual(spawn.slice(0, 6), [
            "--mode",
            "rpc",
            "--session-id",
            `delegate-${job.details.id}`,
            "--session-dir",
            sessionDir,
        ]);
        assert.deepEqual(spawn.slice(6, 10), ["--model", "anthropic/m", "--tools", job.details.tools.join(",")]);
        assert.ok(!spawn.includes("--no-session"), "child would start a fresh session");
        // A skill-less launch pins nothing.
        assert.ok(!spawn.some((arg) => arg.includes("Read these skills")), "a skill-less launch must pin nothing");
        await cancelJob(app, job);
    });

    it("passes the requested skills to the child once each", async () => {
        const root = mkdtempSync(join(tmpdir(), "pi-delegate-skill-files-"));
        const skillFile = (name: string, content: string) => {
            const dir = join(root, name);
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, "SKILL.md"), content);
            return {
                name,
                description: `${name} skill`,
                filePath: join(dir, "SKILL.md"),
                baseDir: dir,
                sourceInfo: {},
                disableModelInvocation: false,
            };
        };
        const firstSkill = skillFile("first-skill", "First rules.");
        const secondSkill = skillFile("second-skill", "Second rules.");
        try {
            const app = tuiSession([firstSkill, secondSkill]);
            const job = await app.delegate.execute(
                "call",
                {
                    agent: "explorer",
                    description: "skills",
                    task: "trace it",
                    skills: ["first-skill", "second-skill", "first-skill"],
                },
                undefined,
                () => {},
                app.tuiCtx,
            );
            const spawn = await findSpawn(`delegate-${job.details.id}`);
            assert.ok(spawn, "child never spawned");
            assert.deepEqual(job.details.skills, ["first-skill", "second-skill"]);
            const pinned = spawn.filter((arg, index) => spawn[index - 1] === "--append-system-prompt");
            assert.deepEqual(
                pinned.filter((arg) => arg.startsWith("Read these skills before starting")),
                [
                    [
                        "Read these skills before starting and follow them:",
                        `- first-skill: ${firstSkill.filePath}`,
                        `- second-skill: ${secondSkill.filePath}`,
                    ].join("\n"),
                ],
                "each named skill must be pinned once with its name and path",
            );
            const card = app.delegate.renderResult(job, { expanded: true }, theme, { isError: false, keyHint });
            assert.match(card.render(160).join("\n"), /Skills: first-skill, second-skill/);
            // The pin is the only argv difference: a launch without skills gets the rest byte for byte.
            const plain = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "skills", task: "trace it" },
                undefined,
                () => {},
                app.tuiCtx,
            );
            const plainSpawn = await findSpawn(`delegate-${plain.details.id}`);
            assert.ok(plainSpawn, "plain child never spawned");
            const withoutPin = (argv: string[]) =>
                argv.filter(
                    (arg, index) =>
                        !arg.startsWith("Read these skills before starting") &&
                        !(arg === "--append-system-prompt" && argv[index + 1]?.startsWith("Read these skills")),
                );
            const stripId = (argv: string[]) => argv.map((arg) => arg.replace(/delegate-[0-9a-f]+/, "delegate-ID"));
            assert.deepEqual(
                stripId(withoutPin(spawn)),
                stripId(plainSpawn),
                "skills must add nothing to the argv but the pin",
            );
            await cancelJob(app, plain);
            await cancelJob(app, job);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("fails an unknown skill before spawning", async () => {
        const app = tuiSession([{ name: "known-skill", filePath: "/skills/known-skill/SKILL.md" }]);
        const before = spawnedChildren(pi.dir).length;
        await assert.rejects(
            app.delegate.execute(
                "call",
                { agent: "explorer", description: "x", task: "y", skills: ["nope"] },
                undefined,
                () => {},
                app.tuiCtx,
            ),
            /Unknown skill "nope"\. Available skills: known-skill\./,
        );
        assert.equal(spawnedChildren(pi.dir).length, before, "a rejected launch must not spawn");
    });

    it("fails an unknown skill before cloning an isolated delegate", async () => {
        const repo = tempGitRepo({ "tracked.txt": "one\n" });
        const app = tuiSession([{ name: "known-skill", filePath: "/skills/known-skill/SKILL.md" }]);
        const before = spawnedChildren(pi.dir).length;
        try {
            await assert.rejects(
                app.delegate.execute(
                    "call",
                    { agent: "explorer", description: "x", task: "y", skills: ["nope"], isolated: true },
                    undefined,
                    () => {},
                    { ...app.tuiCtx, cwd: repo.dir },
                ),
                /Unknown skill "nope"\./,
            );
            assert.equal(existsSync(join(repo.dir, ".pi", "worktrees")), false, "an unknown skill must not clone");
            assert.equal(spawnedChildren(pi.dir).length, before, "a rejected launch must not spawn");
        } finally {
            repo.remove();
        }
    });

    // A switch would abort live children at shutdown, so it cancels while any run; with none it passes through.
    it("blocks a session switch while delegates are running", async () => {
        const app = tuiSession();
        const event = { type: "session_before_switch", reason: "new" };

        assert.equal(app.handlers.session_before_switch(event, app.tuiCtx), undefined);
        const job = await startJob(app, "switch gate");
        assert.deepEqual(app.handlers.session_before_switch(event, app.tuiCtx), { cancel: true });
        assert.ok(app.state.notifications.some((line) => /1 delegate\(s\) still running/.test(line)));
        await cancelJob(app, job);
        assert.equal(app.handlers.session_before_switch(event, app.tuiCtx), undefined);
    });
});

describe("inspector", () => {
    it("lists a job's skills under its tools", async () => {
        const app = tuiSession([
            {
                name: "probe-skill",
                description: "Probe",
                filePath: "/skills/probe-skill/SKILL.md",
                baseDir: "/skills/probe-skill",
                sourceInfo: {},
                disableModelInvocation: false,
            },
        ]);
        const job = await app.delegate.execute(
            "call",
            { agent: "explorer", description: "with skills", task: "trace it", skills: ["probe-skill"] },
            undefined,
            () => {},
            app.tuiCtx,
        );
        const observing = app.inspect.handler("", { mode: "tui", ui: app.ui });
        const view = await withTimeout(app.viewerReady);
        const rows = view.render(80);
        const toolsRow = rows.findIndex((row: string) => row.includes("read, grep"));
        const skillsRow = rows.findIndex((row: string) => row.split("│")[1]?.includes("probe-skill"));
        assert.ok(toolsRow >= 0 && skillsRow === toolsRow + 1, "skills row missing right under the tools row");
        assert.match(rows[skillsRow + 1].split("│")[1], /─{20}/);
        await cancelJob(app, job);
        view.handleInput("\x1b");
        await observing;
    });

    it("opens the observer on a live job", async () => {
        const app = tuiSession();
        const first = await startJob(app, "first run");
        await finishJob(app, first);
        const second = await startJob(app, "second run", longTask);
        assert.match(app.state.widgetLines.join("\n"), /1 running · 2 total/);
        assert.match(app.state.widgetLines.join("\n"), new RegExp(`${second.details.id} explorer second run`));

        const observing = app.inspect.handler("", { mode: "tui", ui: app.ui });
        const view = await withTimeout(app.viewerReady);
        // The child's first user message arrives only once its process answers the launch prompt, which a ticker
        // frame can precede on a loaded machine.
        await until(
            () => view.render(80).join("\n").includes("Trace delegates"),
            "initial user message missing from inspector",
        );
        const renderCount = app.state.renders;
        await withTimeout(new Promise<void>((resolve) => (app.state.onRender = resolve)));
        assert.ok(app.state.renders > renderCount, "ticker did not redraw the observer");
        colored.length = 0;
        const rows = view.render(80);
        const opened = rows.join("\n");
        assert.ok(
            rows.some((row: string) => row.split("│")[1]?.includes("Trace delegates")),
            "initial user message missing from inspector",
        );
        assert.match(rows[0], /\[Jobs\]  Activity · 1 running · 2 total/);
        assert.doesNotMatch(rows[0], /Jobs \(/);
        assert.doesNotMatch(rows[0], /Delegates/);
        assert.match(opened, /second run/);
        assert.match(opened, /signal\./);
        assert.ok(rows.some((row: string) => row.includes(second.details.model)));
        assert.ok(
            rows.findIndex((row: string) => row.includes(second.details.model)) <
                rows.findIndex((row: string) => row.includes("Trace delegates")),
        );
        assert.match(opened, new RegExp(`✓ ${first.details.id} explorer`));
        assert.match(opened, new RegExp(`${second.details.id} explorer`));
        assert.match(rows[2].split("│")[0], new RegExp(`${second.details.id} explorer`));
        assert.match(rows[2].split("│")[1], new RegExp(`${second.details.id} explorer`));
        assert.ok(colored.some(([color, text]) => color === "muted" && text === second.details.id));
        assert.ok(colored.some(([color, text]) => color === "toolTitle" && text === "explorer"));
        const toolsRow = rows.findIndex((row: string) => row.includes("read, grep, find, ls"));
        const titleRow = rows.findIndex((row: string) => row.split("│")[1]?.includes("second run"));
        assert.ok(rows.findIndex((row: string) => row.includes(second.details.model)) < toolsRow);
        assert.match(rows[toolsRow + 1].split("│")[1], /─{20}/);
        assert.equal(titleRow, 2);
        assert.ok(titleRow < rows.findIndex((row: string) => row.includes("Trace delegates")));
        assert.doesNotMatch(rows[toolsRow].split("│")[1], /Tools:/);
        const narrow = view.render(32).join("\n");
        assert.match(narrow, /read, grep/);
        assert.match(narrow, /find, ls/);
        assert.equal(view.render(32).length, app.tui.terminal.rows, "long task must not grow the pane");
        assert.match(rows[4].split("│")[0], /\d+s/);
        // The task reaches the pane only as the child's first user message.
        assert.match(opened, /Trace delegates/);
        assert.ok(
            rows.every((row: string) => !row.split("│")[0]?.includes("Trace")),
            "task leaked into the sidebar",
        );
        assert.doesNotMatch(opened, /Model:|Task:/);

        // What the overlay stub saw while opening.
        assert.equal(app.state.overlay?.overlay, true);
        assert.deepEqual(app.state.overlay?.overlayOptions, {
            width: "100%",
            maxHeight: "100%",
            row: 0,
            col: 0,
        });
        assert.equal(app.state.overlay?.height, app.tui.terminal.rows);
        assert.deepEqual(
            app.state.overlay?.historyWidths.second,
            app.state.overlay?.historyWidths.first,
            "the history width changed between frames",
        );
        assert.equal(app.state.overlay?.historyWidths.first.length, 1, "the history rendered more than once per frame");
        assert.ok(
            rows.every((row: string) => visibleWidth(row) === 80),
            "inspector rows must fill the width",
        );

        // The status mark is static; only the elapsed time of a running job moves the row.
        const frozen = view.render(80)[2];
        assert.match(frozen.split("│")[0], /◐/);
        const originalNow = Date.now;
        try {
            Date.now = () => originalNow() + 1000;
            assert.notEqual(view.render(80)[2], frozen, "running job elapsed time stayed frozen");
        } finally {
            Date.now = originalNow;
        }

        view.handleInput("down");
        assert.match(view.render(80).join("\n"), /first run/);
        assert.match(view.render(80).join("\n"), /Count/);
        assert.match(view.render(80).join("\n"), /a\.ts/);
        assert.match(view.render(80).join("\n"), /read, grep, find, ls/);
        const recentRows = view.render(80);
        const recentStats = recentRows[7].split("│")[0].match(/37k\/1\.0M · \d+s/)?.[0];
        assert.ok(recentStats, "finished job tokens and time missing from list");
        assert.doesNotMatch(recentRows.join("\n"), /\b\d+ tool calls?\b/);
        const now = Date.now;
        try {
            Date.now = () => now() + 60000;
            assert.ok(view.render(80).join("\n").includes(recentStats!), "finished job elapsed time kept ticking");
        } finally {
            Date.now = now;
        }
        view.handleInput("up");
        assert.match(view.render(80).join("\n"), /second run/);
        view.handleInput("\x1b");
        await observing;
        await cancelJob(app, second);
    });
    it("pages, jumps and expands the activity pane from its keybindings", async () => {
        const app = tuiSession();
        await finishJob(app, await startJob(app, "first run"));
        const second = await startJob(app, "second run", longTask);
        const observing = app.inspect.handler("", { mode: "tui", ui: app.ui });
        const view = await withTimeout(app.viewerReady);
        await steerJob(app, second, guidance);
        view.handleInput("\x1b[C");
        assert.match(view.render(80)[0], /\[Activity\]/);
        const rows = () => view.render(80).map((row: string) => stripVTControlCharacters(row));
        // The pane's counter reports the visible window: first–last/total.
        const counter = () => {
            const match = rows()[21]
                ?.split("│")[1]
                ?.match(/(\d+)–(\d+)\/(\d+)/);
            assert.ok(match, "the activity pane lost its scroll counter");
            return { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) };
        };
        const follow = counter();
        assert.ok(follow.start > 1, "the transcript must be taller than the pane to page it");

        view.handleInput("pageUp");
        assert.equal(counter().start, follow.start - 11, "page up did not move the window back by a page");
        view.handleInput("ctrl+home");
        assert.equal(counter().start, 1);
        view.handleInput("ctrl+end");
        assert.deepEqual(counter(), follow);

        // Expanded tool rows drop the one-line ↳ preview and print the result in full.
        assert.match(rows().join("\n"), /↳/);
        view.handleInput("ctrl+o");
        assert.doesNotMatch(rows().join("\n"), /↳/, "expand did not show the full tool output");

        // The wheel scrolls the pane under the pointer; over the sidebar it moves the selection.
        view.handleInput("ctrl+home");
        const wheel = (x: number, wheelDelta: number) =>
            view.handleMouse({
                type: "wheel",
                button: "none",
                x,
                y: 5,
                screenX: x,
                screenY: 5,
                width: 80,
                height: 24,
                shift: false,
                alt: false,
                ctrl: false,
                wheelDelta,
            });
        assert.ok(wheel(60, -3));
        assert.match(rows().join("\n"), /Jump to latest message · Ctrl\+End/);
        wheel(60, 1000);
        assert.doesNotMatch(rows().join("\n"), /Jump to latest message/, "the pill stayed at the bottom");
        // A click on the pill jumps to the bottom, like pi's own.
        wheel(60, -3);
        const pillY = rows().findIndex((row: string) => row.includes("Jump to latest message"));
        const pillX = rows()[pillY].indexOf("Jump to latest message");
        view.handleMouse({
            type: "click",
            button: "left",
            x: pillX,
            y: pillY,
            screenX: pillX,
            screenY: pillY,
            width: 80,
            height: 24,
            shift: false,
            alt: false,
            ctrl: false,
        });
        assert.doesNotMatch(
            rows().join("\n"),
            /Jump to latest message/,
            "a click on the pill did not jump to the bottom",
        );
        wheel(5, 1);
        assert.match(rows()[2].split("│")[1] ?? "", /first run/, "the wheel over the sidebar did not move");
        assert.doesNotMatch(rows().join("\n"), /↳/, "a transcript built after expanding must render expanded");

        // A click on a job row selects it, like pi's select list.
        view.handleMouse({
            type: "click",
            button: "left",
            x: 5,
            y: 2,
            screenX: 5,
            screenY: 2,
            width: 80,
            height: 24,
            shift: false,
            alt: false,
            ctrl: false,
        });
        assert.match(rows()[2].split("│")[1] ?? "", /second run/, "a click on a job row did not select it");

        view.handleInput("ctrl+o");
        assert.match(rows().join("\n"), /↳/, "collapse did not restore the preview");

        view.handleInput("\x1b");
        await observing;
        await cancelJob(app, second);
    });

    it("follows a live steer in the activity pane", async () => {
        const app = tuiSession();
        await finishJob(app, await startJob(app, "first run"));
        const second = await startJob(app, "second run", longTask);
        const observing = app.inspect.handler("", { mode: "tui", ui: app.ui });
        const view = await withTimeout(app.viewerReady);
        const before = app.state.renders;
        const steered = await steerJob(app, second, guidance);
        assert.equal(steered.details.toolCalls, 105);
        assert.match(
            app.steer
                .renderResult(steered, { expanded: false }, theme, { isError: false, keyHint })
                .render(120)
                .join("\n"),
            new RegExp(`✓ ${second.details.id} explorer second run`),
        );
        assert.ok(app.state.renders > before, "live activity did not redraw the observer");
        await withTimeout(new Promise<void>((resolve) => (app.state.onRender = resolve)));
        assert.match(app.state.widgetLines.join("\n"), /37k\/1\.0M/);
        assert.doesNotMatch(app.state.widgetLines.join("\n"), /\b\d+ tool calls?\b/);
        view.handleInput("\x1b[C");
        assert.match(view.render(80)[0], /\[Activity\]/);
        assert.doesNotMatch(view.render(80)[0], /\[Jobs/);
        assert.match(view.render(80).join("\n"), /src\/104\.ts/);
        const liveRows = view.render(80).map(stripVTControlCharacters);
        assert.ok(
            liveRows.some((row: string) => row.split("│")[1]?.includes("Parent guidance")),
            "steer message missing from the history pane",
        );
        const guidanceRow = liveRows.findIndex((row: string) => row.includes("Parent guidance"));
        assert.ok(guidanceRow >= 0, "steer text missing from live inspector");
        assert.equal(liveRows[guidanceRow + 1]?.split("│")[1]?.trim(), "", "steer paragraph break lost");
        assert.match(liveRows[guidanceRow + 2], /Keep both paragraphs\./);
        assert.match(
            liveRows.at(-3)?.split("│")[1] ?? "",
            /3\.7%\/1\.0M  \d+(–\d+)?\/\d+\b/,
            "the pane's footer line lost the usage totals or the scroll counter",
        );
        assert.doesNotMatch(liveRows[0] ?? "", /3\.7%\/1\.0M/, "the footer owns context, not the header");
        assert.match(liveRows[0] ?? "", / · \d+s( · \d+s idle)?\s*$/, "the header keeps the elapsed time");
        assert.match(view.render(80)[4].split("│")[0], /    37k\/1\.0M · \d+s/);
        assert.doesNotMatch(view.render(80).join("\n"), /\b\d+ tool calls?\b/);
        view.handleInput("\x1b");
        await observing;
        await cancelJob(app, second);
    });

    it("keeps a scrolled-back history in place while the job finishes", async () => {
        const app = tuiSession();
        await finishJob(app, await startJob(app, "first run"));
        const second = await startJob(app, "second run", longTask);
        const observing = app.inspect.handler("", { mode: "tui", ui: app.ui });
        const view = await withTimeout(app.viewerReady);
        await steerJob(app, second, guidance);
        view.handleInput("\x1b[C");
        const toolsRow = view.render(80).findIndex((row: string) => row.includes("read, grep, find, ls"));
        for (let i = 0; i < 3; i++) view.handleInput("up");
        const scrolledLine = view.render(80)[toolsRow + 3];
        const report = app.nextMessage();
        await steerJob(app, second, "Final parent guidance");
        assert.equal(view.render(80)[toolsRow + 3], scrolledLine, "new events moved the scrolled-back history");
        const secondReport = await withTimeout(report);
        assert.equal(secondReport.message.details.error, undefined);
        assert.match(reportCard(app, secondReport), new RegExp(`✓ ${second.details.id} explorer second run`));
        view.handleInput("\x1b");
        await observing;
    });

    it("reopens with the finished transcript", async () => {
        const app = tuiSession();
        const job = await startJob(app, "second run", longTask);
        await finishJob(app, job, "Final parent guidance");
        const observing = app.inspect.handler("", { mode: "tui", ui: app.ui });
        const view = await withTimeout(app.viewerReady);
        for (let i = 0; i < 30; i++) view.handleInput("down");
        assert.match(view.render(80).join("\n"), /Count/);
        view.invalidate();
        assert.match(view.render(80).join("\n"), /a\.ts/);
        view.handleInput("\x1b");
        await observing;
        assert.equal(app.state.screens, 1);

        // A fresh inspector must retain both steer messages after the job finishes.
        app.tui.terminal.rows = 40;
        const reopenedReady = new Promise<any>((resolve) => (app.state.showViewer = resolve));
        const reopening = app.inspect.handler("", { mode: "tui", ui: app.ui });
        const reopened = await withTimeout(reopenedReady);
        const text = reopened.render(80).join("\n");
        assert.match(text, /Parent guidance/);
        assert.match(text, /Keep both paragraphs\./);
        assert.match(text, /Final parent guidance/);
        assert.match(text, /Count/);
        assert.match(stripVTControlCharacters(reopened.render(80).at(-3) ?? ""), /3\.7%\/1\.0M/);
        reopened.handleInput("\x1b");
        await reopening;
        assert.equal(app.state.screens, 2);
    });

    it("lists running and finished jobs", async () => {
        const app = tuiSession();
        const first = await startJob(app, "first run");
        await finishJob(app, first);
        const second = await startJob(app, "second run", longTask);
        await steerJob(app, second, guidance);
        const listed = await app.list.execute();
        assert.doesNotMatch(listed.content[0].text, /\b\d+ tool calls?\b/);
        // The list result renders job identity rows from details, not the model-facing text; the call line is Pi's.
        assert.equal(typeof app.list.renderCall, "undefined");
        assert.ok(
            listed.details.jobs.some((job: any) => job.id === second.details.id && job.agent === "explorer"),
            "running job missing from list details",
        );
        assert.ok(
            listed.details.jobs.every((job: any) => job.messages.length === 0),
            "delegate_list copied the transcript into its result",
        );
        // The list shows finished jobs too, each with its terminal status.
        assert.ok(
            listed.details.jobs.some((job: any) => job.id === first.details.id && job.status === "done"),
            "finished job missing from list details",
        );
        assert.match(listed.content[0].text, new RegExp(`${first.details.id} explorer · done`));
        const contentLines = listed.content[0].text.split("\n");
        assert.match(
            contentLines.find((line: string) => line.includes(second.details.id)) ?? "",
            / · \d+s \/ \d+s( · .+)?$/,
            "delegate_list content lost the running job's idle time",
        );
        assert.doesNotMatch(
            contentLines.find((line: string) => line.includes(first.details.id)) ?? "",
            /\/ \d+s( · .+)?$/,
            "delegate_list content showed idle time for a finished job",
        );
        colored.length = 0;
        const listCard = app.list
            .renderResult(listed, { expanded: false }, theme, { isError: false, keyHint })
            .render(120)
            .map(stripVTControlCharacters);
        assert.equal(listCard[0].trim(), "", "list rows missing their footer separator");
        assert.match(
            listCard.slice(1).join("\n"),
            new RegExp(`${second.details.id} explorer second run · 37k/1\\.0M · \\d+s`),
        );
        assert.ok(colored.some(([color, text]) => color === "toolTitle" && text === "explorer"));
        assert.match(
            app.list
                .renderResult(
                    { content: [{ type: "text", text: "No delegates yet." }], details: undefined },
                    { expanded: false },
                    theme,
                    { isError: false, keyHint },
                )
                .render(80)
                .join("\n"),
            /No delegates yet\./,
        );
        // Statuses, identity and previews all render through the shared color vocabulary.
        assert.deepEqual([...new Set(colored.map(([color]) => color))].sort(), [
            "muted",
            "success",
            "toolOutput",
            "toolTitle",
            "warning",
        ]);
        await cancelJob(app, second);
    });
});

describe("session restore", () => {
    // pi --continue loads a fresh extension; finished jobs come back from the session branch.
    it("rebuilds the finished jobs from the session branch", async () => {
        const app = tuiSession();
        const job = await startJob(app, "second run", longTask);
        await finishJob(app, job, "Final parent guidance");
        const handlers: Record<string, any> = {};
        const restored = registerExtension({ on: (event, handler) => (handlers[event] = handler) });
        // A restored job has no messages in memory: the inspector reads the session file the child wrote.
        assert.ok(
            readdirSync(sessionDir).some((name) => name.endsWith(`_delegate-${job.details.id}.jsonl`)),
            "the fake child did not persist its session",
        );
        handlers.session_start({}, { ...app.tuiCtx, sessionManager: { getBranch: () => app.savedEntries } });
        app.tui.terminal.rows = 40;
        const restoredReady = new Promise<any>((resolve) => (app.state.showViewer = resolve));
        const restoring = restored.inspect.handler("", { mode: "tui", ui: app.ui });
        const view = await withTimeout(restoredReady);
        const text = view.render(80).join("\n");
        assert.match(text, /second run/);
        assert.match(text, /Final parent guidance/);
        assert.match(text, /Count/);
        // Launch plus completion entries restore as one job per id, not two rows.
        assert.match(text, /0 running · 1 total/, "restored jobs listed more than once");
        view.handleInput("\x1b");
        await restoring;
        assert.equal(app.state.screens, 1);
    });
});

describe("cwd", () => {
    it("resolves a relative cwd against the session cwd and spawns there", async () => {
        const repo = tempGitRepo({ "seed.txt": "seed\n" });
        try {
            const sub = join(repo.dir, "pkg", "sub");
            mkdirSync(sub, { recursive: true });
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: repo.dir };
            const job = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "subdir run", task: "trace it", cwd: "pkg/sub" },
                undefined,
                () => {},
                ctx,
            );
            const launch = app.savedEntries.find(
                (entry) => entry.data?.id === job.details.id && entry.data.status === "running",
            )!.data;
            assert.equal(launch.cwd, sub);
            assert.equal(await childCwd(`delegate-${job.details.id}`), sub);
            await cancelJob(app, job);
        } finally {
            repo.remove();
        }
    });

    it("rejects a missing or non-directory cwd before spawning", async () => {
        const repo = tempGitRepo({ "file.txt": "x\n" });
        try {
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: repo.dir };
            const before = spawnedChildren(pi.dir).length;
            await assert.rejects(
                app.delegate.execute(
                    "call",
                    { agent: "explorer", description: "missing", task: "trace it", cwd: "nope" },
                    undefined,
                    () => {},
                    ctx,
                ),
                /does not exist/,
            );
            await assert.rejects(
                app.delegate.execute(
                    "call",
                    { agent: "explorer", description: "file", task: "trace it", cwd: "file.txt" },
                    undefined,
                    () => {},
                    ctx,
                ),
                /not a directory/,
            );
            assert.equal(spawnedChildren(pi.dir).length, before);
        } finally {
            repo.remove();
        }
    });

    it("clones the delegate cwd's repository and applies there", async () => {
        const sessionRepo = tempGitRepo({ "session.txt": "session\n" });
        const targetRepo = tempGitRepo({ "target.txt": "target\n" });
        try {
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: sessionRepo.dir };
            const job = await app.delegate.execute(
                "call",
                {
                    agent: "explorer",
                    description: "other repo",
                    task: "trace it",
                    cwd: targetRepo.dir,
                    isolated: true,
                },
                undefined,
                () => {},
                ctx,
            );
            const clone = join(targetRepo.dir, ".pi", "worktrees", job.details.id);
            assert.equal(job.details.isolation.clone, clone);
            assert.equal(existsSync(join(sessionRepo.dir, ".pi", "worktrees")), false);
            assert.equal(await childCwd(`delegate-${job.details.id}`), clone);
            await cancelJob(app, job);
            writeFileSync(join(clone, "work.txt"), "work\n");
            const applied = await app
                .tool("delegate_apply")
                .execute("call", { id: job.details.id }, undefined, () => {}, ctx);
            assert.match(applied.content[0].text, /Applied the changes/);
            assert.equal(readFileSync(join(targetRepo.dir, "work.txt"), "utf8"), "work\n");
            assert.equal(existsSync(join(sessionRepo.dir, "work.txt")), false);
            assert.equal(existsSync(clone), false);
        } finally {
            sessionRepo.remove();
            targetRepo.remove();
        }
    });

    it("rejects a clone with a cwd outside that clone's repository", async () => {
        const firstRepo = tempGitRepo({ "seed.txt": "seed\n" });
        const otherRepo = tempGitRepo({ "seed.txt": "seed\n" });
        try {
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: firstRepo.dir };
            const owner = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "owner", task: "trace it", isolated: true },
                undefined,
                () => {},
                ctx,
            );
            await cancelJob(app, owner);
            const before = spawnedChildren(pi.dir).length;
            await assert.rejects(
                app.delegate.execute(
                    "call",
                    {
                        agent: "explorer",
                        description: "guest",
                        task: "trace it",
                        clone: owner.details.id,
                        cwd: otherRepo.dir,
                    },
                    undefined,
                    () => {},
                    ctx,
                ),
                /outside that repository/,
            );
            assert.equal(spawnedChildren(pi.dir).length, before);
            await app.tool("delegate_discard").execute("call", { id: owner.details.id }, undefined, () => {}, ctx);
        } finally {
            firstRepo.remove();
            otherRepo.remove();
        }
    });

    it("isolates a launch in a repository subdirectory and applies there", async () => {
        const sessionRepo = tempGitRepo({ "session.txt": "session\n" });
        const targetRepo = tempGitRepo({ "target.txt": "target\n" });
        try {
            const sub = commitSubdir(targetRepo, "pkg/sub");
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: sessionRepo.dir };
            const job = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "subdir isolated", task: "trace it", cwd: sub, isolated: true },
                undefined,
                () => {},
                ctx,
            );
            const clone = join(targetRepo.dir, ".pi", "worktrees", job.details.id);
            assert.equal(job.details.isolation.clone, clone);
            assert.equal(await childCwd(`delegate-${job.details.id}`), join(clone, "pkg", "sub"));
            await cancelJob(app, job);
            writeFileSync(join(clone, "pkg", "sub", "applied.txt"), "applied\n");
            const applied = await app
                .tool("delegate_apply")
                .execute("call", { id: job.details.id }, undefined, () => {}, ctx);
            assert.match(applied.content[0].text, /Applied the changes/);
            assert.equal(readFileSync(join(sub, "applied.txt"), "utf8"), "applied\n");
        } finally {
            sessionRepo.remove();
            targetRepo.remove();
        }
    });

    it("clones a subdirectory cwd with a symlink canonicalized", async () => {
        const sessionRepo = tempGitRepo({ "session.txt": "session\n" });
        const targetRepo = tempGitRepo({ "target.txt": "target\n" });
        const linkDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-delegate-cwd-link-")));
        try {
            const sub = commitSubdir(targetRepo, "pkg/sub");
            const link = join(linkDir, "repo-link");
            symlinkSync(sub, link, "dir");
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: sessionRepo.dir };
            const job = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "symlink cwd", task: "trace it", cwd: link, isolated: true },
                undefined,
                () => {},
                ctx,
            );
            const clone = join(targetRepo.dir, ".pi", "worktrees", job.details.id);
            const launch = app.savedEntries.find(
                (entry) => entry.data?.id === job.details.id && entry.data.status === "running",
            )!.data;
            assert.equal(launch.cwd, realpathSync(sub));
            assert.equal(job.details.isolation.clone, clone);
            assert.equal(await childCwd(`delegate-${job.details.id}`), join(clone, "pkg", "sub"));
            const sameAlias = app.delegate
                .renderCall({ agent: "explorer", description: "same alias", task: "trace it", cwd: sub }, theme, {
                    expanded: false,
                    keyHint,
                    cwd: link,
                })
                .render(120)
                .map((row: string) => stripVTControlCharacters(row).trimEnd());
            assert.equal(sameAlias[0], "delegate explorer same alias");
            await cancelJob(app, job);
            await app.tool("delegate_discard").execute("call", { id: job.details.id }, undefined, () => {}, ctx);
        } finally {
            sessionRepo.remove();
            targetRepo.remove();
            rmSync(linkDir, { recursive: true, force: true });
        }
    });

    it("expands ~ in cwd", async () => {
        const dir = join(homedir(), "pi-delegate-tilde-cwd");
        mkdirSync(dir, { recursive: true });
        const app = tuiSession();
        try {
            const job = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "tilde cwd", task: "trace it", cwd: "~/pi-delegate-tilde-cwd" },
                undefined,
                () => {},
                app.tuiCtx,
            );
            const launch = app.savedEntries.find(
                (entry) => entry.data?.id === job.details.id && entry.data.status === "running",
            )!.data;
            assert.equal(launch.cwd, realpathSync(dir));
            assert.equal(await childCwd(`delegate-${job.details.id}`), realpathSync(dir));
            await cancelJob(app, job);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("inherits a cloned job's non-session repository subdirectory", async () => {
        const sessionRepo = tempGitRepo({ "session.txt": "session\n" });
        const targetRepo = tempGitRepo({ "target.txt": "target\n" });
        try {
            const sub = commitSubdir(targetRepo, "pkg/sub");
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: sessionRepo.dir };
            const owner = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "owner subdir", task: "trace it", cwd: sub, isolated: true },
                undefined,
                () => {},
                ctx,
            );
            const clone = join(targetRepo.dir, ".pi", "worktrees", owner.details.id);
            await cancelJob(app, owner);
            const guest = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "guest subdir", task: "trace it", clone: owner.details.id },
                undefined,
                () => {},
                ctx,
            );
            assert.equal(guest.details.isolation.clone, clone);
            const launch = app.savedEntries.find(
                (entry) => entry.data?.id === guest.details.id && entry.data.status === "running",
            )!.data;
            assert.equal(launch.cwd, realpathSync(sub));
            assert.equal(await childCwd(`delegate-${guest.details.id}`), join(clone, "pkg", "sub"));
            await cancelJob(app, guest);
            await app.tool("delegate_discard").execute("call", { id: guest.details.id }, undefined, () => {}, ctx);
        } finally {
            sessionRepo.remove();
            targetRepo.remove();
        }
    });

    it("rejects an isolated cwd inside an existing delegate clone", async () => {
        const repo = tempGitRepo({ "seed.txt": "seed\n" });
        try {
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: repo.dir };
            const owner = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "outer owner", task: "trace it", isolated: true },
                undefined,
                () => {},
                ctx,
            );
            const clone = owner.details.isolation.clone;
            await cancelJob(app, owner);
            const nested = join(clone, "nested");
            mkdirSync(nested, { recursive: true });
            const before = spawnedChildren(pi.dir).length;
            await assert.rejects(
                app.delegate.execute(
                    "call",
                    { agent: "explorer", description: "nested", task: "trace it", cwd: nested, isolated: true },
                    undefined,
                    () => {},
                    ctx,
                ),
                /inside the clone of delegate job/,
            );
            assert.equal(spawnedChildren(pi.dir).length, before);
            await app.tool("delegate_discard").execute("call", { id: owner.details.id }, undefined, () => {}, ctx);
        } finally {
            repo.remove();
        }
    });

    it("handles a repository subdirectory named ..foo for cloning and validation", async () => {
        const sessionRepo = tempGitRepo({ "session.txt": "session\n" });
        const targetRepo = tempGitRepo({ "target.txt": "target\n" });
        try {
            const sub = commitSubdir(targetRepo, "..foo");
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: sessionRepo.dir };
            const owner = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "dotdot dir", task: "trace it", cwd: sub, isolated: true },
                undefined,
                () => {},
                ctx,
            );
            const clone = join(targetRepo.dir, ".pi", "worktrees", owner.details.id);
            assert.equal(owner.details.isolation.clone, clone);
            assert.equal(await childCwd(`delegate-${owner.details.id}`), join(clone, "..foo"));
            await cancelJob(app, owner);
            const guest = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "dotdot guest", task: "trace it", clone: owner.details.id, cwd: sub },
                undefined,
                () => {},
                ctx,
            );
            assert.equal(guest.details.isolation.clone, clone);
            assert.equal(await childCwd(`delegate-${guest.details.id}`), join(clone, "..foo"));
            await cancelJob(app, guest);
            await app.tool("delegate_discard").execute("call", { id: guest.details.id }, undefined, () => {}, ctx);
        } finally {
            sessionRepo.remove();
            targetRepo.remove();
        }
    });

    it("rejects an isolated cwd under .pi/worktrees even without a stored clone", async () => {
        const repo = tempGitRepo({ "seed.txt": "seed\n" });
        try {
            const nested = join(repo.dir, ".pi", "worktrees", "ghost-id", "nested");
            mkdirSync(nested, { recursive: true });
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: repo.dir };
            const before = spawnedChildren(pi.dir).length;
            await assert.rejects(
                app.delegate.execute(
                    "call",
                    { agent: "explorer", description: "ghost clone", task: "trace it", cwd: nested, isolated: true },
                    undefined,
                    () => {},
                    ctx,
                ),
                /clone of delegate job "ghost-id"/,
            );
            assert.equal(spawnedChildren(pi.dir).length, before);
        } finally {
            repo.remove();
        }
    });

    it("hides a delegate_list cwd that differs only by a symlink alias", async () => {
        const repo = tempGitRepo({ "seed.txt": "seed\n" });
        const linkDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-delegate-list-link-")));
        try {
            const sub = commitSubdir(repo, "pkg/sub");
            const link = join(linkDir, "sub-link");
            symlinkSync(sub, link, "dir");
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: link };
            const job = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "symlink alias run", task: "trace it" },
                undefined,
                () => {},
                ctx,
            );
            const listed = await app.list.execute("call", {}, undefined, () => {}, ctx);
            const line = listed.content[0].text
                .split("\n")
                .find((candidate: string) => candidate.includes(job.details.id));
            assert.ok(line, "listed job missing");
            assert.doesNotMatch(line, /pkg\/sub|sub-link/);
            const rendered = app.list
                .renderResult(listed, { expanded: false }, theme, { isError: false, keyHint, cwd: link })
                .render(120)
                .map((row: string) => stripVTControlCharacters(row))
                .find((row: string) => row.includes(job.details.id));
            assert.ok(rendered, "rendered listed job missing");
            assert.doesNotMatch(rendered, /pkg\/sub|sub-link/);
            await cancelJob(app, job);
        } finally {
            rmSync(linkDir, { recursive: true, force: true });
            repo.remove();
        }
    });

    it("shows a differing cwd in calls and delegate_list, and hides a matching one", async () => {
        const repo = tempGitRepo({ "seed.txt": "seed\n" });
        try {
            commitSubdir(repo, "pkg/sub");
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: repo.dir };
            const call = app.delegate
                .renderCall({ agent: "explorer", description: "run", task: "trace it", cwd: "pkg/sub" }, theme, {
                    expanded: false,
                    keyHint,
                    cwd: repo.dir,
                })
                .render(120)
                .map((row: string) => stripVTControlCharacters(row).trimEnd());
            assert.equal(call[0], "delegate explorer run pkg/sub");
            const same = app.delegate
                .renderCall({ agent: "explorer", description: "run", task: "trace it", cwd: repo.dir }, theme, {
                    expanded: false,
                    keyHint,
                    cwd: repo.dir,
                })
                .render(120)
                .map((row: string) => stripVTControlCharacters(row).trimEnd());
            assert.equal(same[0], "delegate explorer run");
            const different = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "different cwd", task: "trace it", cwd: "pkg/sub" },
                undefined,
                () => {},
                ctx,
            );
            const matching = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "matching cwd", task: "trace it" },
                undefined,
                () => {},
                ctx,
            );
            const listed = await app.list.execute("call", {}, undefined, () => {}, ctx);
            const lines = listed.content[0].text.split("\n");
            assert.match(lines.find((line: string) => line.includes(different.details.id)) ?? "", / · pkg\/sub · /);
            assert.doesNotMatch(lines.find((line: string) => line.includes(matching.details.id)) ?? "", /pkg\/sub/);
            const rendered = app.list
                .renderResult(listed, { expanded: false }, theme, { isError: false, keyHint, cwd: repo.dir })
                .render(120)
                .map((row: string) => stripVTControlCharacters(row))
                .join("\n");
            assert.match(rendered, / explorer pkg\/sub · /);
            await cancelJob(app, different);
            await cancelJob(app, matching);
        } finally {
            repo.remove();
        }
    });

    it("keeps the job cwd when a finished job continues", async () => {
        const sessionRepo = tempGitRepo({ "session.txt": "session\n" });
        const targetRepo = tempGitRepo({ "target.txt": "target\n" });
        try {
            const app = tuiSession();
            const ctx = { ...app.tuiCtx, cwd: sessionRepo.dir };
            const job = await app.delegate.execute(
                "call",
                {
                    agent: "explorer",
                    description: "other repo run",
                    task: "trace it",
                    cwd: targetRepo.dir,
                    isolated: true,
                },
                undefined,
                () => {},
                ctx,
            );
            await finishJob(app, job);
            const report = app.nextMessage();
            const revived = await app.steer.execute(
                "call",
                { id: job.details.id, message: "revive: finish it" },
                undefined,
                () => {},
                ctx,
            );
            assert.equal(revived.details.isolation.clone, join(targetRepo.dir, ".pi", "worktrees", job.details.id));
            assert.equal(
                await childCwd(`delegate-${job.details.id}`),
                join(targetRepo.dir, ".pi", "worktrees", job.details.id),
            );
            await withTimeout(report);
        } finally {
            sessionRepo.remove();
            targetRepo.remove();
        }
    });
});

describe("cancel and strict parameters", () => {
    it("keeps the cancelled job identity in the call header", async () => {
        const app = tuiSession();
        const job = await startJob(app, "cancelled run");
        await cancelJob(app, job);
        assert.match(
            stripVTControlCharacters(
                app.cancel.renderCall({ id: job.details.id }, theme, { expanded: false, keyHint }).render(120)[0],
            ),
            new RegExp(`^delegate_cancel ${job.details.id} explorer`),
            "cancelled delegate identity lost from call header",
        );
    });

    // Strict models inject literal null and "null" for optional params they omit.
    it("treats null optional params as absent", async () => {
        const app = tuiSession();
        const nulled = await app.delegate.execute(
            "call",
            { agent: "explorer", description: "null params", task: "trace it", model: null },
            undefined,
            () => {},
            app.tuiCtx,
        );
        assert.match(nulled.details.id, /^[0-9a-f]{8}$/);
        assert.match(nulled.details.model, /^anthropic\/m/);
        const stringy = await app.delegate.execute(
            "call",
            {
                agent: "explorer",
                description: "string null params",
                task: "trace it",
                model: "null",
                isolated: "null",
                cwd: "null",
            },
            undefined,
            () => {},
            app.tuiCtx,
        );
        assert.match(stringy.details.model, /^anthropic\/m/);
        assert.equal(stringy.details.isolation, undefined);
        await cancelJob(app, nulled);
        await cancelJob(app, stringy);
    });

    // pi coerces a bare "null" for an array param into ["null"] before execute runs.
    it('treats a ["null"] array optional as omitted', async () => {
        const app = tuiSession();
        const job = await app.delegate.execute(
            "call",
            {
                agent: "explorer",
                description: "array null params",
                task: "trace it",
                skills: ["null"],
                tools: ["null"],
            },
            undefined,
            () => {},
            app.tuiCtx,
        );
        assert.equal(job.details.skills, undefined);
        assert.ok(!job.details.tools.includes("null"));
        const spawn = await findSpawn(`delegate-${job.details.id}`);
        assert.ok(spawn, "child never spawned");
        assert.ok(!spawn.some((arg) => arg.startsWith("Read these skills")), 'a ["null"] skill must pin nothing');
        await cancelJob(app, job);
    });

    // A strict model sends "" for an optional array, which pi turns into [""] before execute.
    it("ignores blank skill and tool entries while trimming names", async () => {
        const app = tuiSession([{ name: "known-skill", filePath: "/skills/known-skill/SKILL.md" }], ["read", "extra"]);
        const job = await app.delegate.execute(
            "call",
            { agent: "explorer", description: "d", task: "t", skills: ["", " known-skill "], tools: [" ", " extra "] },
            undefined,
            () => {},
            app.tuiCtx,
        );
        assert.deepEqual(job.details.skills, ["known-skill"]);
        assert.ok(job.details.tools.includes("extra"));
        await cancelJob(app, job);
    });

    it("treats empty and whitespace model as omitted on delegate and delegate_steer", async () => {
        setSettings({ delegate: { models: { cheap: "anthropic/agent:low" } } });
        try {
            const app = tuiSession();
            const job = await app.delegate.execute(
                "call",
                { agent: "explorer", description: "blank model", task: "trace it", model: "" },
                undefined,
                () => {},
                app.tuiCtx,
            );
            const spawn = await findSpawn(`delegate-${job.details.id}`);
            assert.ok(spawn, "child never spawned");
            assert.equal(spawn[spawn.indexOf("--model") + 1], "anthropic/agent");
            assert.equal(spawn[spawn.indexOf("--thinking") + 1], "low");
            await cancelJob(app, job);
            const report = app.nextMessage();
            const revived = await app.steer.execute(
                "call",
                { id: job.details.id, message: "revive: finish it", model: " \t " },
                undefined,
                () => {},
                app.tuiCtx,
            );
            assert.equal(revived.details.model, "anthropic/agent:low");
            await withTimeout(report);
        } finally {
            setSettings({});
        }
    });
});
