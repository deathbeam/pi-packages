import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Type } from "typebox";
import { argText, callRenderer, capLines, cappedRows, moreLines, resultText } from "@deathbeam/pi-shared";
import type { ExtensionAPI, ExtensionContext, Skill, Theme } from "@earendil-works/pi-coding-agent";
import { getAgentDir, renderDiff } from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, Text, TruncatedText } from "@earendil-works/pi-tui";
import {
    appendOutput,
    capDiff,
    COLLAPSED_OUTPUT_LINES,
    type DelegateDetails,
    type DelegateReport,
    elapsedMs,
    idleSegment,
    isolationWords,
    jobIdentity,
    jobLine,
    jobSummary,
    launchResult,
    piDiff,
    reportText,
    resultFallback,
    resultHeader,
    reviveHint,
    statusText,
    tally,
    toolLines,
    widgetJobs,
} from "./src/format.ts";
import { runChild, sessionMessages } from "./src/child.ts";
import { createJobStore, type DelegateJob, lastToolCall, type InspectJob } from "./src/store.ts";
import { applyClone, cloneCwd, createIsolation, cloneStat, removeClone, type IsolationState } from "./src/isolation.ts";
import { registerInspector } from "./src/inspector.ts";
import {
    agentByName,
    agentRoster,
    agentsFor,
    configFor,
    contextWindowFor,
    resolveModel,
    unresolvedAlias,
    type AgentFile,
} from "./src/agents.ts";

type SteerDetails = Pick<
    DelegateJob,
    "id" | "agent" | "description" | "toolCalls" | "contextTokens" | "contextWindow"
> & {
    message: string;
    elapsedMs: number;
};

const DELEGATION_TOOLS = new Set([
    "delegate",
    "delegate_apply",
    "delegate_discard",
    "delegate_list",
    "delegate_steer",
    "delegate_cancel",
]);
const WIDGET_KEY = "delegate";
const RESULT_MESSAGE = "delegate-result";
const REMINDER_MESSAGE = "delegate-reminder";
const EXPLORATION_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "powershell", "web_search", "web_fetch"]);
const FIRST_REMINDER_AT = 5;
const DELEGATE_SESSION_DIR = join(getAgentDir(), "sessions", "delegates");
const INTERRUPTED_MESSAGE = "delegate-interrupted";
const MODEL_PARAM =
    "Model alias (listed under Available agents) or an explicit provider/model id, with an optional :<thinking> suffix. Agents default to a fitting model, so set this only when the user asks for a model or a report shows the default fell short.";
const DELEGATE_PROMPT =
    "The orchestrator, another agent, wrote your task as a brief; you cannot see its conversation or ask it questions, so treat the brief as the user's whole request. Stay within the brief's scope and fill its gaps with your tools; if you are still blocked, stop and report what you tried and the exact blocker. The orchestrator sees none of your tool calls, only your final message: make that report stand alone and end it with findings, not questions or offers. List every file you changed, including through shell commands, formatters or generators; list each verification command with its result; and name what remains unverified.";

function resolveSkills(names: string[], available: Skill[]): Skill[] {
    return names.map((name) => {
        const skill = available.find((candidate) => candidate.name === name);
        if (!skill) {
            const known = available.map((candidate) => candidate.name).join(", ") || "(none)";
            throw new Error(`Unknown skill "${name}". Available skills: ${known}.`);
        }
        return skill;
    });
}

function jobId(value: unknown): string {
    return argText(value).replace(/^job\s+/i, "");
}
/** Strict models inject literal "null" for optional params they omit; treat it as absent. */
function optional<T>(value: T): T | undefined {
    return (value as unknown) === null || value === "null" ? undefined : value;
}

/** pi coerces a bare "null" for an array param into ["null"] before execute runs; treat it as omitted. */
function stringList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.length === 1 && value[0] === "null" ? [] : (value as string[]);
}

/** Status icon, identity, and the muted detail line: the row the widget and delegate_list both show. */
function jobRow(theme: Theme, job: InspectJob, now: number): string {
    return `${statusText(theme, job.status)} ${jobIdentity(theme, job)} ${theme.fg("muted", `${jobLine(job, elapsedMs(job, now))}${idleSegment(job, now)}`)}`;
}

export default function (pi: ExtensionAPI) {
    const store = createJobStore(pi.appendEntry);
    // A cancelled child can outlive its job row; a revive waits for it so two children never share a pinned session.
    const exiting = new Map<string, Promise<void>>();
    // A clone an apply, a discard or an empty drop owns: a revive that waited on the same exiting child must not spawn into it.
    const closing = new Set<string>();
    // Jobs whose revive is still launching, so a second revive does not rebuild a dropped job's clone under the first.
    const reviving = new Set<string>();

    // One warning per alias per session: an unset alias must not nag on every delegate call.
    const warnedAliases = new Set<string>();
    // pi's loaded skills for this session; a child only gets the ones a launch names.
    let availableSkills: Skill[] = [];

    /** An unset alias silently uses the session model, so name it and where it came from. */
    function warnAlias(alias: string | undefined, source: string, ctx: ExtensionContext) {
        if (!alias || !ctx.hasUI || warnedAliases.has(alias)) return;
        warnedAliases.add(alias);
        ctx.ui.notify(
            `Delegate model alias "${alias}" from ${source} is not set in delegate.models, so it uses the session model.`,
            "warning",
        );
    }

    /** Waits for a cancelled child to exit; a child that never closes must not block its successor forever. */
    async function waitForExit(id: string) {
        const closed = exiting.get(id);
        if (!closed) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), 6_000);
            timer.unref();
        });
        const result = await Promise.race([closed.then(() => "closed" as const), timeout]);
        clearTimeout(timer);
        if (result === "timeout") throw new Error(`Delegate job "${id}" is still exiting; try again.`);
    }

    let ticker: ReturnType<typeof setInterval> | undefined;
    // Prompts are read once; drift happens one quick search at a time, so count it and nudge at 5, 10, 20, ...
    let directCalls = 0;
    let nextReminder = FIRST_REMINDER_AT;

    function jobTarget(rawId: unknown, theme: Theme): string {
        const id = jobId(rawId);
        const job = store.find(id);
        return job ? jobIdentity(theme, job) : theme.fg("muted", id || "…");
    }

    /** The job-id tools all identify the job the same way. */
    function idCall(toolName: string, payload: (args: any) => string = () => "") {
        return callRenderer(toolName, (args, theme) => jobTarget(args?.id, theme), payload);
    }

    /** The clone is the unit: every job id that ran in it is only a handle, so state changes reach all of them. */
    function jobsInClone(clone: string) {
        return store.all().filter((job) => job.isolation?.clone === clone);
    }

    function clonedJob(id: string) {
        const job = store.findOrThrow(id);
        const isolation = job.isolation;
        if (!isolation)
            throw new Error(
                job.cloneClosed === "empty"
                    ? `The clone of delegate job "${id}" had no changes, so it was removed when the job finished.`
                    : job.cloneClosed
                      ? `The clone of delegate job "${id}" was already applied or discarded.`
                      : `Delegate job "${id}" did not run in an isolated clone.`,
            );
        return { job, isolation };
    }

    /** Closing a clone is a clone-wide operation: every job id that ran in it stops pointing at it. */
    async function closeClone(isolation: IsolationState, closed: NonNullable<InspectJob["cloneClosed"]>) {
        await removeClone(isolation);
        for (const shared of jobsInClone(isolation.clone)) {
            shared.isolation = undefined;
            shared.cloneClosed = closed;
            store.save(shared);
        }
    }

    /** One job at a time per clone: a shared clone is a shared working directory. */
    async function requireIdleClone(isolation: IsolationState) {
        const busy = store.live().find((job) => job.isolation?.clone === isolation.clone);
        if (busy)
            throw new Error(`Delegate job "${busy.id}" is running in this clone; wait for it or cancel it first.`);
        // A cancelled child leaves the live set at once but can keep writing in its clone until SIGKILL.
        for (const job of jobsInClone(isolation.clone)) await waitForExit(job.id);
    }

    /** The refusal for a clone an apply, a discard or an empty drop owns. */
    function closingError(clone: string) {
        return new Error(`The clone at ${clone} is being applied, discarded or removed; wait for it to finish.`);
    }

    /** Claims the clone before waiting; on success the mark stays as the tombstone a waiting revive checks. */
    async function claimClone<T>(isolation: IsolationState, run: () => Promise<T>): Promise<T> {
        // The claim must be exclusive, or a second apply or discard runs git in a clone the first is rewriting.
        if (closing.has(isolation.clone)) throw closingError(isolation.clone);
        closing.add(isolation.clone);
        try {
            await requireIdleClone(isolation);
            return await run();
        } catch (error) {
            // A failed operation keeps the clone, so children may still spawn in it.
            closing.delete(isolation.clone);
            throw error;
        }
    }

    function refreshWidget(ctx: ExtensionContext) {
        if (!ctx.hasUI) return;
        const jobs = store.live();
        if (jobs.length === 0) {
            ctx.ui.setWidget(WIDGET_KEY, undefined);
            return;
        }
        const theme = ctx.ui.theme;
        const now = Date.now();
        const { shown, hidden } = widgetJobs(jobs);
        const counts = tally(jobs.length, store.all(), now);
        const lines = [`${statusText(theme, "running")} ${theme.fg("muted", counts)}`];
        for (const job of shown) {
            lines.push(jobRow(theme, job, now));
            const { tool, result } = lastToolCall(job);
            if (tool)
                lines.push(
                    ...toolLines(theme, tool.name, tool.detail, result?.text, result?.isError).map(
                        (line) => `   ${line}`,
                    ),
                );
        }
        if (hidden) lines.push(`   ${theme.fg("muted", `… ${hidden} more running · /delegate to view all`)}`);

        // A component factory, because Pi cuts string-array widgets at ten lines.
        ctx.ui.setWidget(WIDGET_KEY, () => {
            const container = new Container();
            for (const line of lines) container.addChild(new TruncatedText(line, 1, 0));
            return container;
        });
    }

    function syncTicker(ctx: ExtensionContext) {
        // Elapsed time is the only row the widget cannot get from a store change, so it redraws once a second.
        if (store.live().length > 0) ticker ??= setInterval(() => refreshWidget(ctx), 1000);
        else if (ticker) {
            clearInterval(ticker);
            ticker = undefined;
        }
    }

    /**
     * The clone lines for a report: the location and change stat the orchestrator applies from, or the fact
     * that a clone no delegate wrote to was dropped rather than left for a delegate_discard call.
     */
    async function settleIsolation(job: DelegateJob, signal?: AbortSignal): Promise<string> {
        const { isolation } = job;
        if (!isolation) return "";
        const stat = await cloneStat(isolation, signal);
        const location = `Isolated clone: ${isolation.clone}`;
        if (stat === undefined) return location;
        if (stat) return `${location}\n\nChanges in this clone:\n${stat}`;
        // A refused claim means an apply, a discard or another job owns the clone; its own result says what became of it.
        try {
            await claimClone(isolation, () => closeClone(isolation, "empty"));
        } catch {
            return location;
        }
        // Unlike an applied or discarded clone, this path comes back when the job is revived.
        closing.delete(isolation.clone);
        job.isolation = undefined;
        return `Isolated clone ${isolation.clone} had no changes, so it was removed.`;
    }

    async function finishJob(ctx: ExtensionContext, job: DelegateJob, output?: string, error?: string) {
        if (!store.finish(job, error ? "failed" : "done", error ? `Error: ${error}` : undefined)) return;
        syncTicker(ctx);
        refreshWidget(ctx);
        const cloneLines = await settleIsolation(job);
        const report: DelegateReport = {
            id: job.id,
            agent: job.agent,
            description: job.description,
            toolCalls: job.toolCalls,
            contextTokens: job.contextTokens,
            contextWindow: job.contextWindow,
            elapsedMs: elapsedMs(job),
            output: [output ?? "", cloneLines].filter(Boolean).join("\n\n"),
            error,
            isolation: job.isolation,
        };
        // Idle: this starts a new turn. Streaming: steer the report in at the next turn boundary;
        // a follow-up waits for a run end that a parent stuck polling may never reach.
        pi.sendMessage(
            { customType: RESULT_MESSAGE, content: reportText(report), display: true, details: report },
            { triggerTurn: true, deliverAs: "steer" },
        );
    }

    /** The delegate_cancel path, shared with the inspector: finish the row, abort the child, refresh the widget. */
    function cancelRunningJob(ctx: ExtensionContext, id: string) {
        const job = store.liveJob(id);
        if (!job) throw new Error(`No running delegate job "${id}".`);
        store.finish(job, "cancelled");
        job.controller.abort();
        syncTicker(ctx);
        refreshWidget(ctx);
        return job;
    }

    /** Continues a finished or interrupted job in its pinned session with message as its next instruction; delegate_steer's revive path, shared with the inspector. */
    async function reviveJob(ctx: ExtensionContext, id: string, message: string, model?: string, signal?: AbortSignal) {
        await waitForExit(id);
        const prior = store.findOrThrow(id);
        // A parallel apply/discard can close the clone while we wait; re-check before spawning in the main tree.
        if (prior.cloneClosed && prior.cloneClosed !== "empty")
            throw new Error(
                `The isolated clone of delegate job "${id}" was already applied or discarded; delegate_steer cannot continue it. Start a fresh delegate with a condensed brief instead.`,
            );
        const agent = agentByName(ctx.cwd, prior.agent, ctx.isProjectTrusted(), pi.getSettings());
        // A revive of a dropped job rebuilds its clone before the spawn check, so a second one must not rebuild it under the first.
        if (reviving.has(id))
            throw new Error(`Delegate job "${id}" is already running; wait for it or cancel it first.`);
        reviving.add(id);
        try {
            return await runDelegate(
                ctx,
                agent,
                prior,
                {
                    description: prior.description,
                    model: model ?? prior.model,
                    // A clone dropped for having no changes comes back fresh from the current main tree, so the job keeps its isolation.
                    isolated: Boolean(prior.isolation) || prior.cloneClosed === "empty",
                },
                prior.task,
                signal,
                message,
            );
        } finally {
            reviving.delete(id);
        }
    }

    /** Runs one delegate child: foreground runs return their output, background ones report on completion. */
    async function runDelegate(
        ctx: ExtensionContext,
        agent: AgentFile,
        prior: InspectJob | undefined,
        fields: {
            description: string;
            model?: string;
            isolated?: boolean;
            clone?: IsolationState;
            skills?: string[];
            tools?: string[];
        },
        task: string,
        signal: AbortSignal | undefined,
        prompt = task,
    ) {
        const entrypoint = process.argv[1];
        if (!entrypoint) throw new Error("Pi CLI entrypoint missing; start Pi from its CLI to delegate.");
        const requested = fields.model ?? agent.model;
        const models = configFor(pi.getSettings()).models;
        const { model, thinking } = resolveModel(requested, models, ctx);
        warnAlias(
            unresolvedAlias(requested, models),
            fields.model ? "the delegate request" : `the ${agent.name} agent`,
            ctx,
        );
        if (!model) throw new Error(`No model found for "${requested}".`);
        const active = pi.getActiveTools();
        // A revived job runs with exactly the tools it started with.
        const base = prior?.tools?.length ? prior.tools : agent.tools?.length ? agent.tools : active;
        const extra = fields.tools ?? [];
        // Like an unknown skill, an unknown tool name fails the launch before any clone or spawn.
        const unknown = extra.filter((tool) => !active.includes(tool));
        if (unknown.length)
            throw new Error(`Unknown tools: ${unknown.join(", ")}. Active tools: ${active.join(", ")}.`);
        const tools = [...new Set([...base, ...extra])].filter((tool) => !DELEGATION_TOOLS.has(tool));
        // A revived job runs with exactly the skills it started with.
        const skills = prior ? (prior.skills ?? []) : [...new Set(fields.skills ?? [])];
        // Resolved here, before any clone or spawn: an unknown skill name must fail the launch with no side effects.
        const resolvedSkills = skills.length ? resolveSkills(skills, availableSkills) : [];
        const skillPins = resolvedSkills.length
            ? [
                  "Read these skills before starting and follow them:",
                  ...resolvedSkills.map((skill) => `- ${skill.name}: ${skill.filePath}`),
              ].join("\n")
            : undefined;
        const displayModel = thinking ? `${model}:${thinking}` : model;
        const id = prior?.id ?? randomUUID().slice(0, 8);
        const isolation =
            prior?.isolation ??
            fields.clone ??
            (fields.isolated ? await createIsolation(ctx.cwd, id, signal) : undefined);
        if (isolation) await requireIdleClone(isolation);

        const job: DelegateJob = {
            // A revived job keeps its id: the pinned child session id reopens the old transcript.
            id,
            agent: agent.name,
            description: fields.description.trim(),
            task,
            model: displayModel,
            status: "running",
            messages: prior ? sessionMessages(DELEGATE_SESSION_DIR, prior.id) : [],
            tools,
            skills,
            toolCalls: 0,
            startedAt: Date.now(),
            lastOutputAt: Date.now(),
            contextWindow: contextWindowFor(ctx, model),
            isolation,
            controller: new AbortController(),
        };
        const details: DelegateDetails = {
            id: job.id,
            agent: job.agent,
            model: displayModel,
            tools,
            skills: skills.length ? skills : undefined,
            background: ctx.hasUI,
            isolation: job.isolation,
        };
        const args = [
            "--session-id",
            `delegate-${job.id}`,
            "--session-dir",
            DELEGATE_SESSION_DIR,
            "--model",
            model,
            "--tools",
            tools.join(","),
        ];
        if (thinking) args.push("--thinking", thinking);
        args.push("--append-system-prompt", DELEGATE_PROMPT);
        if (agent.prompt) args.push("--append-system-prompt", agent.prompt);
        // The pin names the skills this job was launched with; the delegate reads each one.
        if (skillPins) args.push("--append-system-prompt", skillPins);
        const cwd = isolation ? cloneCwd(isolation, ctx.cwd) : ctx.cwd;
        if (isolation)
            args.push(
                "--append-system-prompt",
                `You are working in an isolated git clone at ${isolation.clone}. Your working directory is ${cwd}; run every command from it with relative paths. Any path under ${ctx.cwd} means the same file under ${cwd}. Your edits stay in this clone until the orchestrator applies them.${tools.includes("bash") ? " Git commands that write, such as commit and rebase, work here and change only this clone. `git diff main-snapshot` shows every change made in it." : ""}`,
            );
        // Same tick as the spawn: a claim that landed while we waited would delete the clone under a fresh child.
        if (isolation && closing.has(isolation.clone)) throw closingError(isolation.clone);
        // Two revives of one finished job both pass requireIdleClone, so only the first may spawn on that id.
        if (store.liveJob(id))
            throw new Error(`Delegate job "${id}" is already running; wait for it or cancel it first.`);
        const child = spawn(process.execPath, [entrypoint, "--mode", "rpc", ...args], {
            cwd,
            shell: false,
            stdio: "pipe",
        });
        store.launch(job);
        const run = runChild(
            child,
            prompt,
            // Foreground runs also stop on the tool's own abort (Esc); delegate_cancel and shutdown use the controller.
            details.background || !signal ? job.controller.signal : AbortSignal.any([signal, job.controller.signal]),
            (update) => store.record(job, update),
            Boolean(prior),
        );
        job.steer = run.steer;
        job.swapModel = run.swapModel;
        const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
        exiting.set(job.id, closed);
        void closed.then(() => {
            if (exiting.get(job.id) === closed) exiting.delete(job.id);
        });
        if (!details.background) {
            try {
                const output = await run.done;
                store.finish(job, "done");
                const cloneLines = await settleIsolation(job, signal);
                details.isolation = job.isolation;
                return {
                    content: [{ type: "text" as const, text: [output, cloneLines].filter(Boolean).join("\n\n") }],
                    details,
                };
            } catch (error) {
                // Record the outcome so the launch entry cannot linger as "running".
                const cancelled = error instanceof Error && error.message === "Delegate was aborted";
                store.finish(job, cancelled ? "cancelled" : "failed");
                // Failed jobs are revivable; mirror the failed background report's hint on the thrown error.
                if (!cancelled && error instanceof Error) error.message += `\n${reviveHint(job.id)}`;
                throw error;
            }
        }

        syncTicker(ctx);
        refreshWidget(ctx);
        void run.done
            .then(
                (output) => finishJob(ctx, job, output),
                (error) => finishJob(ctx, job, undefined, error instanceof Error ? error.message : String(error)),
            )
            .catch(() => {});
        return {
            content: [
                {
                    type: "text" as const,
                    text: `${prior ? "Revived" : "Started"} delegate "${job.agent}" in the background (job ${job.id}). Do not call tools solely to wait, even no-op bash commands; when its report is your next dependency, end your turn and it will arrive automatically unless cancelled.`,
                },
            ],
            details,
        };
    }

    /** Swaps a running child's model over the RPC; the child confirms or rejects it, and never restarts. */
    async function swapModel(job: DelegateJob, request: string, ctx: ExtensionContext) {
        if (!job.swapModel) throw new Error(`Delegate job "${job.id}" cannot switch models.`);
        const models = configFor(pi.getSettings()).models;
        const { model, explicit: level } = resolveModel(request, models, ctx);
        warnAlias(unresolvedAlias(request, models), "the delegate_steer request", ctx);
        if (!model) throw new Error(`No model found for "${request}".`);
        const [provider, ...rest] = model.split("/");
        if (!rest.length) throw new Error(`Model "${model}" has no provider prefix.`);
        // Only an explicit :thinking suffix, on the request or its alias, changes the level; an inherited one must not silently reset it.
        // The display lands on the set_model ack, so a thinking-level failure cannot leave it stale.
        await job.swapModel(provider, rest.join("/"), level, () => {
            job.model = model;
            job.contextWindow = contextWindowFor(ctx, model);
        });
        if (level) job.model = `${model}:${level}`;
    }

    // A switch aborts live children at shutdown; quitting keeps the interrupt/revive path, so only switches gate.
    pi.on("session_before_switch", (_event, ctx) => {
        const running = store.live();
        if (!running.length) return;
        ctx.ui.notify(
            `${running.length} delegate(s) still running: wait for them or delegate_cancel them first`,
            "error",
        );
        return { cancel: true };
    });

    pi.on("session_shutdown", () => {
        if (ticker) clearInterval(ticker);
        for (const job of store.live()) job.controller.abort();
        store.clear();
    });

    // Rebuilt from the active branch: abandoned branches are alternative histories.
    function restoreSession(ctx: ExtensionContext) {
        const interrupted = store.restore(ctx.sessionManager.getBranch());
        // Custom entries never reach the model, so announce the interrupted jobs as a steered message.
        if (interrupted.length)
            pi.sendMessage(
                {
                    customType: INTERRUPTED_MESSAGE,
                    content: `<system-reminder>These delegate jobs were interrupted by a restart or crash; their transcripts survive. Continue each with delegate_steer (job id plus your guidance):\n${interrupted
                        .map((job) => {
                            const isolation = isolationWords(job);
                            return `- ${job.id} ${job.agent}: ${job.description}${isolation ? ` (${isolation})` : ""}`;
                        })
                        .join("\n")}</system-reminder>`,
                    display: false,
                },
                { deliverAs: "steer" },
            );
    }

    pi.on("session_start", (_event, ctx) => {
        warnedAliases.clear();
        restoreSession(ctx);
        // Agents name an alias up front, so an unset one warns now instead of at the first delegate call.
        const settings = pi.getSettings();
        const models = configFor(settings).models;
        for (const agent of agentsFor(ctx.cwd, ctx.isProjectTrusted(), settings))
            warnAlias(unresolvedAlias(agent.model, models), `the ${agent.name} agent`, ctx);
    });
    pi.on("session_tree", (_event, ctx) => restoreSession(ctx));

    pi.on("before_agent_start", (event, ctx) => {
        availableSkills = event.systemPromptOptions.skills ?? [];
        // Children run without the delegation tools, so only the orchestrating session gets the roster.
        if (pi.getActiveTools().includes("delegate")) {
            event.systemPromptOptions.sections.agents = agentRoster(ctx.cwd, ctx.isProjectTrusted(), pi.getSettings());
        }
        if (event.messageType !== "user") return;
        directCalls = 0;
        nextReminder = FIRST_REMINDER_AT;
    });

    pi.on("tool_result", (event) => {
        // Children run without the delegation tools, so only the orchestrating session is nudged.
        if (!pi.getActiveTools().includes("delegate")) return;
        if (event.toolName === "delegate") {
            directCalls = 0;
            nextReminder = FIRST_REMINDER_AT;
            return;
        }
        // Calls a script or another tool issued are not the model's own steps.
        if (event.parentToolCallId || !EXPLORATION_TOOLS.has(event.toolName) || ++directCalls < nextReminder) return;
        nextReminder *= 2;
        // Steering lands after the current tool batch, so it never cuts parallel calls short.
        pi.sendMessage(
            {
                customType: REMINDER_MESSAGE,
                content: `<system-reminder>You have made ${directCalls} direct exploration calls since your last delegation. If what remains is exploration, research, or a build/test/debug loop, delegate it now, in parallel for independent scopes.</system-reminder>`,
                display: false,
            },
            { deliverAs: "steer" },
        );
    });

    pi.registerMessageRenderer(RESULT_MESSAGE, (message, { expanded, keyHint }, theme) => {
        const report = message.details as DelegateReport | undefined;
        if (!report?.agent) return undefined;
        // Pi already adds the blank line above a custom message; add none here.
        const container = new Container();
        container.addChild(
            new Text(resultHeader(theme, report, jobSummary(report), report.error ? "failed" : "done"), 0, 0),
        );
        if (report.error) container.addChild(new Text(theme.fg("error", report.error), 0, 0));
        else if (report.output) {
            container.addChild(new Spacer(1));
            appendOutput(container, report.output, expanded, theme, keyHint);
        }
        const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
        box.addChild(container);
        return box;
    });

    // Detached from any tool call, so a failed cancel/revive has no result to ride: notify instead of throwing.
    registerInspector(pi, store, DELEGATE_SESSION_DIR, {
        onCancel: (job, ctx) => {
            try {
                cancelRunningJob(ctx, job.id);
            } catch (error) {
                ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
            }
        },
        onRevive: (job, ctx) => {
            void reviveJob(ctx, job.id, "Continue the task above and finish it.").catch((error: unknown) =>
                ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"),
            );
        },
    });

    pi.registerTool({
        name: "delegate",
        label: "Delegate",
        description: [
            "Start a delegate: a background job that runs one of the available agents on one focused task. Returns a job id immediately; its report arrives as a follow-up message. A delegate starts with the project instructions and the skill list but none of this conversation.",
            "With isolated: true, the delegate runs in a git clone at .pi/worktrees/<job id>, starting from the main tree as it is now, uncommitted and untracked files included. It never touches the main tree and may commit freely; delegate_apply brings its changes back, delegate_discard drops them.",
            "",
            "To follow up on or redirect an existing job, see delegate_steer.",
        ].join("\n"),
        promptSnippet:
            "Delegate a focused task to a background agent with its own context; only its report comes back, as a later follow-up message",
        promptGuidelines: [
            "You are the orchestrator: plan, split the work, brief delegates, and integrate their reports. Delegate on your own initiative. Your context is the scarce resource: everything you read stays in it and is re-sent with every request.",
            "Work directly only for reading one known file or the lines you are about to edit, one targeted search, a small edit (about 30 lines in one file), a quick verification (one test run or one cited line), or work the user asked you to do yourself. Shell one-liners and scripts that search or read code count as exploration. Drifting into the work one quick search at a time is the failure mode: decide what to delegate before your first exploratory call.",
            "Write `delegate`'s `task` as a self-contained brief: the goal and why it matters, what you know (paths, symbols, errors), scope and constraints, and whether to edit or only report.",
            "Every delegate already reports the files it changed, each verification command with its result, and what remains unverified, in the format its agent's prompt sets; the brief asks only for what to return beyond that (length, path:line evidence).",
            "Pass in the `delegate` call what the agent lacks on its own: `skills` for every skill whose description covers any part of the brief, side tasks included, and `tools` for every tool the brief names that the agent's own tools omit. When unsure, pass it. Name a skill instead of restating its rules in the brief.",
            "Start every independent delegate before waiting on any, ideally in one message; run concurrent jobs that edit the same tree with `isolated: true`, and stay outside running delegates' scopes.",
            "When a delegate report is the next dependency, end your turn with a brief waiting status; its completion wakes you. Use delegate_list only for a one-time status check.",
            "Before calling work done, read every required report and verify its evidence instead of repeating its searches: check the files it names against the applied stat, and open only the cited lines you act on. If a report falls short, delegate a follow-up that names the gap.",
            "For non-trivial work, have a reviewer check the whole change against a base you name in its brief, and steer the same reviewer to re-check fixes. When findings keep tracing back to one root cause or to the approach, by the third round write the spec the code must meet and brief a fresh delegate to rebuild from it; when that spec depends on what the user wants, bring the choice to them.",
        ],
        parameters: Type.Object({
            agent: Type.String({ description: 'Agent to run, by name from the "Available agents" list.' }),
            description: Type.String({
                description: "Short 3-8 word summary of this delegation, shown in the transcript.",
            }),
            task: Type.String({
                description: "Self-contained brief; the delegate cannot see this conversation.",
            }),
            model: Type.Optional(
                Type.String({
                    description: MODEL_PARAM,
                }),
            ),
            skills: Type.Optional(
                Type.Array(Type.String(), {
                    description: "Skill names; the delegate reads these first and follows them",
                }),
            ),
            tools: Type.Optional(
                Type.Array(Type.String(), {
                    description:
                        "Extra tool names added to the agent's own tools when the task needs one it does not have. A name the session does not have is rejected.",
                }),
            ),
            isolated: Type.Optional(
                Type.Boolean({ description: "Run in a new isolated git clone; apply results with delegate_apply." }),
            ),
            clone: Type.Optional(
                Type.String({
                    description:
                        "Job id of an isolated delegate; run in its clone instead of the main tree. Only one job runs in a clone at a time; its base is `main-snapshot`.",
                }),
            ),
        }),
        async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
            const { agent: agentName, description, task } = rawParams;
            if (!agentName || !description || !task) throw new Error("agent, description and task are required.");
            const model = optional(rawParams.model);
            const isolated = optional(rawParams.isolated);
            const cloneId = jobId(optional(rawParams.clone));
            const skills = stringList(optional(rawParams.skills));
            const tools = stringList(optional(rawParams.tools));
            if (cloneId && isolated === false) throw new Error("clone always runs isolated; omit isolated: false.");
            const clone = cloneId ? clonedJob(cloneId).isolation : undefined;
            const agent = agentByName(ctx.cwd, agentName, ctx.isProjectTrusted(), pi.getSettings());
            const effective = clone ? true : (isolated ?? agent.isolated);
            return runDelegate(
                ctx,
                agent,
                undefined,
                { description, model, isolated: effective, clone, skills, tools },
                task,
                signal,
            );
        },

        renderCall: callRenderer(
            "delegate",
            (args, theme) => {
                const agent = argText(args?.agent);
                const description = argText(args?.description);
                const identity = [
                    agent ? theme.fg("toolTitle", theme.bold(agent)) : "",
                    description ? theme.fg("accent", description) : "",
                ]
                    .filter(Boolean)
                    .join(" ");
                return identity || theme.fg("muted", "…");
            },
            (args) => argText(args?.task),
        ),

        renderResult(result, { expanded }, theme, context) {
            const details = result.details as DelegateDetails | undefined;
            const body = resultText(result);
            if (context.isError || !details?.agent) return resultFallback(body, theme, context.isError);
            return launchResult(
                details,
                body,
                details.background ? "started in background" : "completed",
                expanded,
                theme,
                context.keyHint,
            );
        },
    });

    pi.registerTool({
        name: "delegate_steer",
        label: "Steer delegate",
        description:
            "Send a message to a delegate job. A running job reads it before its next model request. A finished job, whatever its status, continues its own transcript (its brief, its work, prior steers) with the message as its next instruction and reports again, so send only what is new. Continue a job for follow-up on the same work. For a new task, or a job past half its context window (shown in its report), start a fresh delegate with a condensed brief of what the old job found.",
        promptSnippet: "Send guidance to a delegate by job id, or continue a finished one",
        parameters: Type.Object({
            id: Type.String({
                description: 'Job id from a delegate tool result or a delegate-result message, such as "38631a01".',
            }),
            message: Type.String({
                description: "Guidance for a running job, or the next instruction for a finished one.",
            }),
            model: Type.Optional(
                Type.String({
                    description: `${MODEL_PARAM} A running job switches live.`,
                }),
            ),
        }),
        async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
            const id = jobId(rawParams.id);
            const model = optional(rawParams.model);
            const running = store.liveJob(id);
            if (running) {
                // A live job without steer would fall into the revive path and double-spawn its pinned session.
                if (!running.steer) throw new Error(`No steerable delegate job "${id}".`);
                try {
                    if (model) await swapModel(running, model, ctx);
                    await running.steer(rawParams.message);
                } catch (error) {
                    // The swap or steer await can outlast the job (a model ack waits up to 30s); raw child errors are cryptic.
                    if (!store.liveJob(id))
                        throw new Error(
                            `Delegate job "${id}" just finished; call delegate_steer again to continue it.`,
                        );
                    throw error;
                }
                const details: SteerDetails = {
                    id: running.id,
                    agent: running.agent,
                    description: running.description,
                    message: rawParams.message,
                    toolCalls: running.toolCalls,
                    contextTokens: running.contextTokens,
                    contextWindow: running.contextWindow,
                    elapsedMs: elapsedMs(running),
                };
                return {
                    content: [
                        {
                            type: "text",
                            text: `Steering message delivered to delegate "${running.agent}" (job ${running.id}).`,
                        },
                    ],
                    details,
                };
            }
            return await reviveJob(ctx, id, rawParams.message, model, signal);
        },

        renderCall: idCall("delegate_steer", (args) => argText(args?.message)),

        renderResult(result, { expanded }, theme, context) {
            const details = result.details as SteerDetails | DelegateDetails | undefined;
            const body = resultText(result);
            if (context.isError || !details?.agent) return resultFallback(body, theme, context.isError);
            if ("message" in details) return new Text(`\n${resultHeader(theme, details, jobSummary(details))}`, 0, 0);
            return launchResult(
                details,
                body,
                details.background ? "revived in background" : "revived",
                expanded,
                theme,
                context.keyHint,
            );
        },
    });

    pi.registerTool({
        name: "delegate_cancel",
        label: "Cancel delegate",
        description: "Cancel a running delegate by job id. It sends no report; delegate_steer can continue it later.",
        promptSnippet: "Cancel a running delegate by job id",
        parameters: Type.Object({
            id: Type.String({ description: "Job id from delegate or delegate_list." }),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const job = cancelRunningJob(ctx, jobId(params.id));
            return {
                content: [
                    { type: "text", text: `Cancellation requested for delegate "${job.agent}" (job ${job.id}).` },
                ],
                details: { id: job.id, agent: job.agent },
            };
        },
        renderCall: idCall("delegate_cancel"),
    });

    pi.registerTool({
        name: "delegate_apply",
        label: "Apply delegate",
        description:
            "Apply an isolated delegate's changes to the main working tree by job id. The delegate's commits and uncommitted changes are 3-way merged onto a fresh snapshot of the main tree, so nearby but non-overlapping edits apply cleanly; only a true conflict fails. A successful apply removes the clone itself. On conflict the clone is kept and the error explains the recovery. No delegate may be running in its clone.",
        promptSnippet: "Apply an isolated delegate's clone to the main tree by job id",
        parameters: Type.Object({
            id: Type.String({ description: "Job id of an isolated delegate; any job id that ran in the clone works." }),
        }),
        async execute(_toolCallId, rawParams, _signal, _onUpdate, _ctx) {
            const id = jobId(rawParams.id);
            const { job, isolation } = clonedJob(id);
            const result = await claimClone(isolation, () => applyClone(isolation));
            if (result.kind === "conflict") {
                closing.delete(isolation.clone);
                // Base rule: base tracks the newest snapshot, so the next apply works whether or not the delegate rebased yet.
                for (const shared of jobsInClone(isolation.clone)) {
                    shared.isolation = { ...isolation, base: result.snapshot };
                    store.save(shared);
                }
                throw new Error(
                    `Main tree changed under delegate job "${job.id}"; conflicting files: ${result.files.join(", ") || "(unknown)"}. The clone at ${isolation.clone} was kept. Steer job ${job.id} with: "The main tree changed under you. Run \`git rebase main-snapshot\`, resolve each conflict, then \`git add\` the files and run \`git rebase --continue\` until the rebase finishes." Then call delegate_apply again.`,
                );
            }
            const stat = result.kind === "applied" ? `\n${result.stat}` : "";
            const capped = result.kind === "applied" ? capDiff(result.diff) : { diff: undefined, note: undefined };
            await closeClone(isolation, "applied");
            return {
                content: [
                    {
                        type: "text",
                        text:
                            result.kind === "empty"
                                ? `Delegate "${job.agent}" (job ${job.id}) made no changes; its clone was removed.`
                                : `Applied the changes of delegate "${job.agent}" (job ${job.id}) to the main tree:${stat}\n(clone removed)`,
                    },
                ],
                details: { id: job.id, agent: job.agent, diff: capped.diff, diffNote: capped.note },
            };
        },
        renderCall: idCall("delegate_apply"),
        renderResult(result, { expanded }, theme, context) {
            const details = result.details as
                { id: string; agent: string; diff?: string; diffNote?: string } | undefined;
            const body = resultText(result);
            if (context.isError || !details?.agent) return resultFallback(body, theme, context.isError);
            const header = `\n${resultHeader(theme, details, "changes applied")}`;
            const diff = details.diff?.trim() ? renderDiff(piDiff(details.diff)) : "";
            if (!diff) return new Text(header, 0, 0);
            // Collapsed shows the head like the other delegate previews; expanded shows the full colored diff.
            const { shown, hidden } = capLines(diff.split("\n"), expanded ? Infinity : COLLAPSED_OUTPUT_LINES);
            if (hidden) shown.push(moreLines(theme, hidden, context.keyHint));
            // The truncation note is plain text: piDiff would otherwise number it as a context line.
            if (details.diffNote) shown.push(theme.fg("muted", details.diffNote));
            const container = new Container();
            container.addChild(new Text(header, 0, 0));
            container.addChild(new Spacer(1));
            container.addChild(new Text(shown.join("\n"), 0, 0));
            return container;
        },
    });

    pi.registerTool({
        name: "delegate_discard",
        label: "Discard delegate clone",
        description:
            "Remove an isolated delegate's clone without applying its changes. Use it instead of delegate_apply, never alongside it: a successful apply already removes the clone, and a discard in the same turn deletes the clone that apply needs.",
        promptSnippet: "Discard an isolated delegate's clone by job id",
        parameters: Type.Object({
            id: Type.String({ description: "Job id of an isolated delegate; any job id that ran in the clone works." }),
        }),
        async execute(_toolCallId, rawParams, _signal, _onUpdate, _ctx) {
            const id = jobId(rawParams.id);
            const { job, isolation } = clonedJob(id);
            await claimClone(isolation, () => closeClone(isolation, "discarded"));
            return {
                content: [
                    {
                        type: "text",
                        text: `Discarded the isolated clone of delegate "${job.agent}" (job ${job.id}); nothing was applied.`,
                    },
                ],
                details: { id: job.id, agent: job.agent, discarded: true },
            };
        },
        renderCall: idCall("delegate_discard"),
    });

    pi.registerTool({
        name: "delegate_list",
        label: "List delegates",
        description: "List delegate jobs with their ids, status, context usage, and elapsed time.",
        promptSnippet: "List delegates and their job ids",
        parameters: Type.Object({}),
        async execute() {
            const now = Date.now();
            const jobs = store.all();
            if (!jobs.length) return { content: [{ type: "text", text: "No delegates yet." }], details: undefined };
            const running = jobs.filter((job) => job.status === "running").length;
            function lastActivity(job: InspectJob) {
                const { tool } = lastToolCall(job);
                return job.status === "running" && tool ? ` · ${tool.name}${tool.detail ? ` ${tool.detail}` : ""}` : "";
            }
            const lines = jobs.map((job) => {
                const tag = isolationWords(job);
                return `- ${job.id} ${job.agent} · ${job.status}${tag ? ` · ${tag}` : ""} · ${jobLine(job, elapsedMs(job, now))}${idleSegment(job, now)}${lastActivity(job)}`;
            });
            return {
                content: [
                    { type: "text", text: `${jobs.length} delegates (${running} running):\n${lines.join("\n")}` },
                ],
                details: { jobs: jobs.map(store.snapshot) },
            };
        },
        renderResult(result, { expanded }, theme, context) {
            const jobs = (result.details as { jobs?: InspectJob[] } | undefined)?.jobs;
            if (!jobs?.length || context.isError) return resultFallback(resultText(result), theme, context.isError);
            const now = Date.now();
            const rows = jobs.map((job) => jobRow(theme, job, now)).join("\n");
            const body = new Text(
                `\n${statusText(theme, "done")} ${theme.fg("muted", `${jobs.length} delegates`)}\n${rows}`,
                0,
                0,
            );
            // +1 keeps the leading blank row from eating into the cap.
            return cappedRows(
                (width) => body.render(width),
                expanded ? Infinity : COLLAPSED_OUTPUT_LINES + 1,
                theme,
                context.keyHint,
            );
        },
    });
}
