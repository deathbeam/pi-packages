import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    calculateContextTokens,
    DEFAULT_MAX_BYTES,
    DEFAULT_MAX_LINES,
    formatSize,
    getMarkdownTheme,
    truncateHead,
    type KeybindingHints,
    type Theme,
} from "@earendil-works/pi-coding-agent";
import {
    type Component,
    Container,
    Markdown,
    Spacer,
    Text,
    TruncatedText,
    truncateToWidth,
} from "@earendil-works/pi-tui";
import type { IsolationState } from "./isolation.ts";
import type { DelegateJob, InspectJob, JobStatus } from "./store.ts";

type UsageInfo = {
    contextTokens?: number;
    contextWindow?: number;
};

export type DelegateReport = {
    id: string;
    agent: string;
    description: string;
    toolCalls: number;
    contextTokens?: number;
    contextWindow?: number;
    elapsedMs: number;
    output?: string;
    error?: string;
    isolation?: IsolationState;
};

/** The isolation state to show for a job: pending means its clone still holds unapplied work. */
type IsolationMark = "isolated" | "pending";

type IsolationStateFields = {
    isolation?: unknown;
    status?: string;
};

export type DelegateDetails = Pick<DelegateJob, "id" | "agent" | "model" | "tools" | "isolation" | "skills"> & {
    background: boolean;
};

export type JobUsage = {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
    cacheHit?: number;
    contextTokens?: number;
};

/** Mirrors pi-plan's STATUS glyphs (packages/pi-plan/src/format.ts); edit both together. */
const STATUS_ICONS = {
    running: "◐",
    done: "✓",
    failed: "✗",
    cancelled: "✗",
    interrupted: "⏸",
} as const satisfies Record<JobStatus, string>;
export const STATUS_COLORS = {
    running: "warning",
    done: "success",
    failed: "error",
    cancelled: "muted",
    interrupted: "warning",
} as const satisfies Record<JobStatus, string>;
/** Each job takes up to 3 rows (job, tool call, tool result); older ones collapse into a footer. */
const WIDGET_MAX_JOBS = 5;
export const COLLAPSED_OUTPUT_LINES = 10;

export function statusText(theme: Theme, status: JobStatus): string {
    return theme.fg(STATUS_COLORS[status], STATUS_ICONS[status]);
}

/** Derives the mark from a job: an isolation with no clone left, or a still-running one, is not pending. */
function isolationMarkOf(job: IsolationStateFields): IsolationMark | undefined {
    if (!job.isolation) return undefined;
    return job.status === "running" ? "isolated" : "pending";
}

/** `⎇`, warning-colored while the clone's work is still unapplied. */
export function jobIdentity(theme: Theme, job: { id: string; agent: string } & IsolationStateFields): string {
    // Details snapshot the job's state, so a transcript line keeps the mark it had when captured.
    const mark = isolationMarkOf(job);
    const branch = mark ? ` ${theme.fg(mark === "pending" ? "warning" : "muted", "⎇")}` : "";
    return `${theme.fg("muted", job.id)} ${theme.fg("toolTitle", theme.bold(job.agent))}${branch}`;
}

export function isolationWords(job: IsolationStateFields): string {
    const mark = isolationMarkOf(job);
    return mark === "pending" ? "isolated, pending delegate_apply" : mark === "isolated" ? "isolated" : "";
}

export function formatTools(tools: string[]): string {
    return tools.join(", ") || "none";
}

function formatTokens(count: number): string {
    if (count < 1000) return String(count);
    if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
    if (count < 1000000) return `${Math.round(count / 1000)}k`;
    if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
    return `${Math.round(count / 1000000)}M`;
}

export function formatDuration(ms: number): string {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function usageStats(usage: UsageInfo, elapsedMs: number): string {
    const tokens = usage.contextTokens
        ? usage.contextWindow
            ? `${formatTokens(usage.contextTokens)}/${formatTokens(usage.contextWindow)}`
            : formatTokens(usage.contextTokens)
        : "";
    return [tokens, formatDuration(elapsedMs)].filter(Boolean).join(" · ");
}

export function usageTokens(usage: any): number | undefined {
    if (!usage) return undefined;
    const tokens = calculateContextTokens(usage);
    return tokens > 0 ? tokens : undefined;
}

/** Context tokens of an answer pi counts: aborted and failed ones carry no usable usage. */
export function answerTokens(message: { stopReason?: string; usage?: any }): number | undefined {
    if (message.stopReason === "aborted" || message.stopReason === "error") return undefined;
    return usageTokens(message.usage);
}

/** Same totals pi's footer builds. */
export function usageFromMessages(
    messages: readonly { role?: string; usage?: any }[],
    contextTokens?: number,
): JobUsage {
    const totals: JobUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    for (const message of messages) {
        const usage = message.usage;
        if (!usage) continue;
        totals.input += usage.input ?? 0;
        totals.output += usage.output ?? 0;
        totals.cacheRead += usage.cacheRead ?? 0;
        totals.cacheWrite += usage.cacheWrite ?? 0;
        totals.cost += usage.cost?.total ?? 0;
        if (message.role !== "assistant") continue;
        const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
        totals.cacheHit = prompt > 0 ? (usage.cacheRead / prompt) * 100 : undefined;
        const total = answerTokens(message);
        if (total) totals.contextTokens = total;
    }
    return { ...totals, contextTokens: totals.contextTokens ?? contextTokens };
}

/** pi's footer stats line. */
export function usageLine(theme: Theme, usage: JobUsage, contextWindow?: number): string {
    const parts: string[] = [];
    if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
    if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
    if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
    if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
    if ((usage.cacheRead > 0 || usage.cacheWrite > 0) && usage.cacheHit !== undefined)
        parts.push(`CH${usage.cacheHit.toFixed(1)}%`);
    if (usage.cost) parts.push(`$${usage.cost.toFixed(3)}`);
    const window = contextWindow ?? 0;
    const percent = window && usage.contextTokens !== undefined ? (usage.contextTokens / window) * 100 : undefined;
    const context =
        percent === undefined ? `?/${formatTokens(window)}` : `${percent.toFixed(1)}%/${formatTokens(window)}`;
    const color = percent === undefined ? undefined : percent > 90 ? "error" : percent > 70 ? "warning" : undefined;
    parts.push(color ? theme.fg(color, context) : context);
    return parts.join(" ");
}

export function elapsedMs(job: { startedAt: number; endedAt?: number }, now = Date.now()): number {
    return (job.endedAt ?? now) - job.startedAt;
}

export function tally(running: number, all: { startedAt: number; endedAt?: number }[], now = Date.now()): string {
    const total = all.reduce((sum, job) => sum + elapsedMs(job, now), 0);
    return `${running} running · ${all.length} total · ${formatDuration(total)}`;
}

/** A tool call's call row and, once it arrives, its result preview row; shared by the widget and the inspector. */
export function toolLines(theme: Theme, name: string, detail: string, result?: string, isError?: boolean): string[] {
    const call = `${theme.fg("toolTitle", theme.bold(name))}${detail ? ` ${theme.fg("accent", detail)}` : ""}`;
    return result ? [call, `${theme.fg("muted", "↳")} ${theme.fg(isError ? "error" : "toolOutput", result)}`] : [call];
}

export function toolCallDetail(toolName: string, args: unknown): string {
    const input = (args ?? {}) as Record<string, unknown>;
    function value(key: string): string {
        return typeof input[key] === "string" ? (input[key] as string).trim() : "";
    }
    const path = value("path") || ".";
    switch (toolName) {
        case "bash":
        case "powershell":
            return value("command").split("\n")[0];
        case "read":
        case "write":
        case "edit":
            return value("path");
        case "grep":
            return `/${value("pattern")}/ in ${path}`;
        case "find":
            return `${value("pattern")} in ${path}`;
        case "ls":
            return path;
        default:
            return "";
    }
}

/** Caps a preview at `maxLines`; callers report the hidden count their own way. */
export function capLines<T>(lines: readonly T[], maxLines: number): { shown: T[]; hidden: number } {
    return { shown: lines.slice(0, maxLines), hidden: Math.max(0, lines.length - maxLines) };
}

/** The report the cap hid, so the model can `read` it instead of losing it; the temp dir is where pi keeps its own tool output. */
function saveFullOutput(text: string): string {
    const path = join(tmpdir(), `pi-delegate-report-${randomBytes(8).toString("hex")}.txt`);
    // `wx` never writes through a link someone else placed at the path, and 0600 keeps a report private.
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
    return path;
}

/** Caps text at pi's limits, keeping the head; with `saveFull`, the whole text goes to a temp file named in the note. */
function capText(text: string, saveFull: boolean): { text: string; note?: string } {
    const cut = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
    if (!cut.truncated) return { text };
    let note = `Output truncated: ${cut.outputLines} of ${cut.totalLines} lines (${formatSize(cut.outputBytes)} of ${formatSize(cut.totalBytes)}).`;
    if (saveFull) {
        try {
            note += ` Full output saved to: ${saveFullOutput(text)}`;
        } catch (error) {
            note += ` Could not save the full output: ${(error as Error).message}`;
        }
    }
    return { text: cut.content, note: `[${note}]` };
}

/** Caps child output; a delegate leads its report with the summary, so the head is what to keep. */
export function limitOutput(text: string): string {
    const { text: head, note } = capText(text, true);
    return note ? `${head}\n\n${note}` : head;
}

/** Caps a diff for storage, keeping the truncation note out of the patch so diff renderers never parse it. */
export function capDiff(text: string): { diff: string; note?: string } {
    const { text: diff, note } = capText(text, false);
    return note ? { diff, note } : { diff };
}

export function textParts(content: unknown): string[] {
    if (typeof content === "string") return [content];
    if (!Array.isArray(content)) return [];
    return content
        .map((part) => (part && typeof part === "object" ? (part as { type?: string; text?: string }) : {}))
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text!);
}

export function resultPreview(result: unknown, maxChars = 120): string | undefined {
    const text = textParts((result as { content?: unknown })?.content).join("\n");
    const line = text
        .split("\n")
        .find((candidate) => candidate.trim())
        ?.trim();
    if (!line) return undefined;
    return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

/** Shared so failed reports and thrown errors phrase the revive hint identically. */
export function reviveHint(id: string): string {
    return `To continue this job, call delegate_steer with id ${id} and a message.`;
}

/** Converts a git unified diff into pi's `+12 content` format, which renderDiff colors; a raw unified diff renders flat. */
export function piDiff(unified: string): string {
    const out: string[] = [];
    let path = "";
    let pathShown = false;
    let hunkSeen = false;
    let oldNum = 0;
    let newNum = 0;
    const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
    // One width for the whole diff, so hunks and files line up.
    const width = Math.max(
        1,
        ...[...unified.matchAll(new RegExp(HUNK, "gm"))].map(
            ([, os, oc, ns, nc]) => String(Math.max(+os! + (+oc! || 1), +ns! + (+nc! || 1)) - 1).length,
        ),
    );
    function header() {
        if (!pathShown) {
            out.push(path);
            pathShown = true;
        }
    }
    function num(prefix: string): string {
        return String(prefix === "-" ? oldNum++ : newNum++).padStart(width, " ");
    }
    for (const line of unified.split("\n")) {
        const file = /^diff --git a\/\S+ b\/(.+)$/.exec(line);
        if (file) {
            path = file[1]!;
            pathShown = false;
            hunkSeen = false;
            continue;
        }
        const hunk = HUNK.exec(line);
        if (hunk) {
            const [, oldStart, , newStart] = hunk;
            header();
            if (hunkSeen) out.push(` ${"".padStart(width, " ")} ...`);
            hunkSeen = true;
            oldNum = Number(oldStart);
            newNum = Number(newStart);
            continue;
        }
        // File-meta noise and the no-newline marker carry no content to render.
        if (!hunkSeen || line.startsWith("\\")) {
            if (/^Binary files .* differ$/.test(line)) header();
            continue;
        }
        const content = line.slice(1);
        if (line.startsWith("+")) out.push(`+${num("+")} ${content}`);
        else if (line.startsWith("-")) out.push(`-${num("-")} ${content}`);
        else {
            out.push(` ${num(" ")} ${content}`);
            oldNum++;
        }
    }
    return out.join("\n");
}

export function reportText(report: DelegateReport): string {
    // Context usage lets the parent judge whether to continue this job or start a fresh one.
    const head = `Delegate "${report.agent}" (job ${report.id}, ${usageStats(report, report.elapsedMs)})`;
    if (report.error) return `${head} failed: ${report.error}\n${reviveHint(report.id)}`;
    const output = (report.output ?? "").trim();
    // The apply hint is for the model only: the transcript renders `output`, so users never see it.
    const hint = report.isolation
        ? `\n\nCall delegate_apply with job ${report.id} to land its changes, or delegate_discard to drop them. Call one, not both: a successful apply removes the clone.`
        : "";
    return `${head} finished.${output ? `\n\n${output}` : ""}${hint}`;
}

export function jobLine(info: { description?: string } & UsageInfo, elapsedMs: number): string {
    return [info.description?.trim(), usageStats(info, elapsedMs)].filter(Boolean).join(" · ");
}

/** Shows the newest jobs; the rest are counted in a "more running" footer. */
export function widgetJobs<T>(jobs: T[]): { shown: T[]; hidden: number } {
    const shown = jobs.slice(-WIDGET_MAX_JOBS);
    return { shown, hidden: jobs.length - shown.length };
}

export function resultFallback(body: string, theme: Theme, isError: boolean): Text {
    const mark = statusText(theme, isError ? "failed" : "done");
    return new Text(`\n${mark} ${theme.fg(isError ? "error" : "toolOutput", body || "(no output)")}`, 0, 0);
}

/** pi's built-in expand hint; callers place it on its own row, so it carries no leading newline. */
export function moreLines(theme: Theme, hidden: number, keyHint: KeybindingHints["keyHint"]): string {
    return `${theme.fg("muted", `... (${hidden} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

/** Markdown joins single-newline lines into one paragraph, so each such break becomes a hard one. */
export function hardBreaks(text: string): string {
    const lines = text.split("\n");
    let fenced = false;
    return lines
        .map((line, index) => {
            const fence = /^\s*(```|~~~)/.test(line);
            const block = fenced || fence || /^\s*([-*+]|\d+\.)\s/.test(line) || /^\s*#/.test(line);
            if (fence) fenced = !fenced;
            return block || !lines[index + 1] ? line : `${line}  `;
        })
        .join("\n");
}

function markdownRows(text: string, width: number): string[] {
    return new Markdown(hardBreaks(text), 0, 0, getMarkdownTheme())
        .render(Math.max(1, width))
        .map((line) => line.trimEnd());
}

/** Rows that depend on nothing but the width: pi renders every component every frame, so compute them once. */
function widthMemo(rows: (width: number) => string[]): Component {
    let memo: { width: number; lines: string[] } | undefined;
    return {
        render: (width) => {
            if (memo?.width !== width) memo = { width, lines: rows(width) };
            return memo.lines;
        },
        invalidate() {
            memo = undefined;
        },
    };
}

/** A body capped to `maxLines` rows, rendered once per width: render() runs every frame and a body can be long. */
export function cappedRows(
    body: (width: number) => readonly string[],
    maxLines: number,
    theme: Theme,
    keyHint: KeybindingHints["keyHint"],
): Component {
    return widthMemo((width) => {
        // Wrapping turns one long line into many, so the cap counts rendered rows.
        const { shown, hidden } = capLines(body(width), maxLines);
        return hidden ? [...shown, truncateToWidth(moreLines(theme, hidden, keyHint), width)] : shown;
    });
}

export function appendOutput(
    container: Container,
    body: string,
    expanded: boolean,
    theme: Theme,
    keyHint: KeybindingHints["keyHint"],
): void {
    container.addChild(
        cappedRows((width) => markdownRows(body, width), expanded ? Infinity : COLLAPSED_OUTPUT_LINES, theme, keyHint),
    );
}

export function toolLayout(
    toolName: string,
    identity: string,
    payload: string,
    theme: Theme,
    expanded: boolean,
    keyHint: KeybindingHints["keyHint"],
): Component {
    const container = new Container();
    if (toolName)
        container.addChild(
            new TruncatedText(`${theme.fg("toolTitle", theme.bold(toolName))}${identity ? ` ${identity}` : ""}`),
        );
    if (!payload.trim()) return container;
    if (toolName) container.addChild(new Spacer(1));
    container.addChild(
        cappedRows(
            (width) => markdownRows(payload, width),
            expanded ? Infinity : COLLAPSED_OUTPUT_LINES,
            theme,
            keyHint,
        ),
    );
    return container;
}

export function resultHeader(
    theme: Theme,
    job: { id: string; agent: string },
    tail: string,
    outcome: JobStatus = "done",
): string {
    return `${statusText(theme, outcome)} ${jobIdentity(theme, job)} ${theme.fg("muted", tail)}`;
}

export function jobSummary(job: {
    description: string;
    contextTokens?: number;
    contextWindow?: number;
    elapsedMs: number;
}): string {
    return `${job.description} ${usageStats(job, job.elapsedMs)}`;
}

export function launchResult(
    details: DelegateDetails,
    body: string,
    status: string,
    expanded: boolean,
    theme: Theme,
    keyHint: KeybindingHints["keyHint"],
): Component {
    const container = new Container();
    // The mark is the call's outcome (launch succeeded); job progress stays in the widget and report.
    container.addChild(new Text(`\n${resultHeader(theme, details, status)}`, 0, 0));
    // The call body already carries the task; only the launch metadata is new here.
    if (expanded)
        container.addChild(
            new Text(
                theme.fg(
                    "muted",
                    [
                        `  Model: ${details.model ?? "default"}`,
                        `  Tools: ${formatTools(details.tools)}`,
                        ...(details.skills?.length ? [`  Skills: ${details.skills.join(", ")}`] : []),
                    ].join("\n"),
                ),
                0,
                0,
            ),
        );
    // Background results arrive as their own message; headless runs still show the output here.
    if (!details.background && body) appendOutput(container, body, expanded, theme, keyHint);
    return container;
}
