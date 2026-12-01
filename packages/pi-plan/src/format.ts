import { getMarkdownTheme, type KeybindingHints, type Theme } from "@earendil-works/pi-coding-agent";
import {
    Container,
    Markdown,
    Spacer,
    Text,
    TruncatedText,
    truncateToWidth,
    type Component,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
    planCount,
    planStatus,
    renameStatuses,
    type Plan,
    type PlanList,
    type PlanStatus,
    type PlanTask,
} from "./store.ts";

/** What a plan tool result carries for its renderer. */
export type PlanDetails = {
    /** plan, plan_task, plan_update and plan_list: the plan the call wrote, or the one it drilled into. */
    plan?: Plan;
    /** plan_task and plan_update: the task the call changed. */
    id?: string;
    /** plan_update: the note this call appended. */
    note?: string;
    /** plan_get: the markdown this call returned. */
    text?: string;
    /** plan_list: every plan the call found, newest write first. */
    list?: PlanList;
};

/** What pi hands a renderer: the model's text, and the details this extension attached. */
type ToolResult = { content: { type: string; text?: string }[]; details?: unknown };

/** What pi hands a renderer beside the result: whether the call failed, and the expand keybinding. */
type ViewContext = { isError: boolean; keyHint: KeybindingHints["keyHint"] };

/** What pi hands a call renderer: whether the row is expanded, and the expand keybinding. */
type CallContext = { expanded: boolean; keyHint: KeybindingHints["keyHint"] };

/** One glyph and color per status; pi-delegate's STATUS_ICONS mirrors these (packages/pi-delegate/src/format.ts), so edit both together. */
const STATUS = {
    pending: { glyph: "○", color: "muted" },
    in_progress: { glyph: "◐", color: "warning" },
    completed: { glyph: "✓", color: "success" },
    blocked: { glyph: "✗", color: "error" },
    cancelled: { glyph: "✗", color: "muted" },
} as const satisfies Record<PlanStatus, { glyph: string; color: string }>;

/** pi caps a collapsed tool result at ten rows; the expansion shows all of them. */
const COLLAPSED_LINES = 10;
/** Rendered markdown by theme, then width and text: render() runs every frame and a body can be long. */
const MARKDOWN_CACHE = new WeakMap<Theme, Map<string, string[]>>();

export function statusText(theme: Theme, status: PlanStatus): string {
    return theme.fg(STATUS[status].color, STATUS[status].glyph);
}

/** A model's arg as text: trimmed, and "" for the literal "null" a strict model sends for an omitted optional. */
export function argText(value: unknown): string {
    const text = typeof value === "string" ? value.trim() : "";
    return text === "null" ? "" : text;
}

/** A status word in its status color; anything that is not a status shows nothing. */
export function statusArg(theme: Theme, status: unknown): string {
    return typeof status === "string" && status in STATUS ? theme.fg(STATUS[status as PlanStatus].color, status) : "";
}

/** The plan a call names, as pi-delegate's jobTarget names its job. */
export function planTarget(args: any, theme: Theme): string {
    return theme.fg("accent", argText(args?.plan) || "…");
}

/** Ids take the accent in a header, the same color planSummary and taskRow give them in the result. */
export function taskTarget(args: any, theme: Theme): string {
    const task = argText(args?.task);
    return task ? theme.fg("accent", task) : "";
}

/** `◐ foo Add widget 2/5`: the plan line every surface shows: tool result footer and inspector row. */
export function planSummary(theme: Theme, plan: Plan): string {
    return `${statusText(theme, planStatus(plan))} ${theme.fg("accent", plan.id)} ${plan.title} ${theme.fg("muted", planCount(plan))}`;
}

/** A task row: glyph, id, title, and the blockers still open; only a completed blocker is no noise worth showing, since a cancelled one still holds the task up. */
export function taskRow(theme: Theme, plan: Plan, task: PlanTask, current = false): string {
    const open = task.dependsOn.filter(
        (id) => !plan.tasks.some((item) => item.id === id && item.status === "completed"),
    );
    const blocked = open.length ? ` ${theme.fg("muted", `· dependsOn ${open.join(" ")}`)}` : "";
    const title = current ? theme.bold(task.title) : task.title;
    return `${statusText(theme, task.status)} ${theme.fg("accent", task.id)} ${title}${blocked}`;
}

/** A task row wrapped to the width; the indent is taskRow's glyph, id and space, so continuations line up under the title. */
export function taskLines(theme: Theme, plan: Plan, task: PlanTask, width: number, current = false): string[] {
    return hanging(taskRow(theme, plan, task, current), width, task.id.length + 3);
}

/** Wrapped rows whose continuations sit `indent` columns in, so a wrapped line never reads as a new one. */
export function hanging(text: string, width: number, indent: number): string[] {
    return wrapTextWithAnsi(text, Math.max(1, width - indent)).map(
        (line, index) => (index ? " ".repeat(indent) : "") + line,
    );
}

/** pi's built-in expand hint; callers place it on its own row, so it carries no leading newline. */
function moreLines(theme: Theme, hidden: number, keyHint: KeybindingHints["keyHint"]): string {
    return `${theme.fg("muted", `... (${hidden} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

/** Markdown reads a lone newline as a space; a planner's one-newline paragraph break is meant as a break. */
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

function capLines<T>(lines: readonly T[], max: number): { shown: T[]; hidden: number } {
    return { shown: lines.slice(0, max), hidden: Math.max(0, lines.length - max) };
}

/** A result view capped to ten rows until the user expands it, then in full. */
function resultView(
    rows: (width: number) => string[],
    theme: Theme,
    expanded: boolean,
    keyHint: KeybindingHints["keyHint"],
): Component {
    return {
        render: (width) => {
            // Wrapping turns one long line into many rows, so the cap counts rendered rows.
            const { shown, hidden } = capLines(rows(width), expanded ? Infinity : COLLAPSED_LINES + 1);
            return hidden ? [...shown, truncateToWidth(moreLines(theme, hidden, keyHint), width)] : shown;
        },
        invalidate() {},
    };
}

/** Markdown as trimmed rows: the hard breaks and the padding trim happen once per theme, width and text. */
export function markdownRows(theme: Theme, text: string, width: number): string[] {
    let cache = MARKDOWN_CACHE.get(theme);
    if (!cache) MARKDOWN_CACHE.set(theme, (cache = new Map()));
    const columns = Math.max(1, width);
    const key = `${columns} ${text}`;
    let rows = cache.get(key);
    if (!rows) {
        rows = new Markdown(hardBreaks(text), 0, 0, getMarkdownTheme()).render(columns).map((line) => line.trimEnd());
        // shortcut: the oldest entries go all at once past 200 bodies, upgrade to an LRU if that shows up.
        if (cache.size >= 200) cache.clear();
        cache.set(key, rows);
    }
    return rows;
}

/** The present parts, a blank row between them: a call body never shows a gap for what the model omitted. */
export function blocks(parts: string[]): string[] {
    return parts.filter((part) => part.trim()).flatMap((part, index) => (index ? ["", part] : [part]));
}

/** A tool call: the name and identity on one truncated row, a blank row, then the body capped like a result. */
function callLayout(toolName: string, identity: string, body: string, theme: Theme, context: CallContext): Component {
    const container = new Container();
    container.addChild(
        new TruncatedText(`${theme.fg("toolTitle", theme.bold(toolName))}${identity ? ` ${identity}` : ""}`),
    );
    if (!body.trim()) return container;
    container.addChild(new Spacer(1));
    container.addChild({
        render: (width) => {
            // Wrapping turns one long line into many rows, so the cap counts rendered rows.
            const { shown, hidden } = capLines(
                markdownRows(theme, body, width),
                context.expanded ? Infinity : COLLAPSED_LINES,
            );
            return hidden ? [...shown, truncateToWidth(moreLines(theme, hidden, context.keyHint), width)] : shown;
        },
        invalidate() {},
    });
    return container;
}

/** The renderCall every plan tool shares: identity beside the name, the model's own markdown under it. */
export function callRenderer(
    toolName: string,
    identity: (args: any, theme: Theme) => string,
    body: (args: any, theme: Theme) => string = () => "",
) {
    return (args: any, theme: Theme, context: CallContext) =>
        callLayout(toolName, identity(args, theme), body(args, theme), theme, context);
}

/** pi styles errors itself, but a custom renderer replaces that default, so keep its look. */
function errorView(body: string, theme: Theme, isError: boolean): Component {
    const mark = statusText(theme, isError ? "blocked" : "completed");
    const text = theme.fg(isError ? "error" : "toolOutput", body || "(no output)");
    return new Text(`\n${mark} ${text}`, 0, 0);
}

function resultText(result: ToolResult): string {
    return result.content.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");
}

/** A failed call carries no details to render; the views fall back to the model's text. */
function detailsOf(result: ToolResult, context: ViewContext): PlanDetails | undefined {
    if (context.isError) return undefined;
    const details = result.details as PlanDetails | undefined;
    renameStatuses(details?.plan);
    for (const plan of details?.list?.plans ?? []) renameStatuses(plan);
    return details;
}

/** What changed: the task row, the note this call appended, and where the plan now stands. */
function updateLines(
    plan: Plan,
    id: string | undefined,
    note: string | undefined,
    theme: Theme,
    width: number,
): string[] {
    const task = plan.tasks.find((item) => item.id === id);
    return [
        "",
        ...(task ? taskLines(theme, plan, task, width) : []),
        ...(note ? hanging(theme.fg("dim", note), width - 2, 0).map((line) => `  ${line}`) : []),
        planSummary(theme, plan),
    ];
}

/** plan_task and plan_update change one task or the plan's notes, so both show the same rows. */
export function changeView(
    result: ToolResult,
    options: { expanded: boolean },
    theme: Theme,
    context: ViewContext,
): Component {
    const d = detailsOf(result, context);
    const plan = d?.plan;
    if (!plan) return errorView(resultText(result), theme, context.isError);
    return resultView(
        (width) => updateLines(plan, d?.id, d?.note, theme, width),
        theme,
        options.expanded,
        context.keyHint,
    );
}

/** plan and plan_get return markdown: the plan header, or that header and the task's brief. */
export function markdownView(
    result: ToolResult,
    options: { expanded: boolean },
    theme: Theme,
    context: ViewContext,
): Component {
    const d = detailsOf(result, context);
    const text = d?.text;
    if (!text) return errorView(resultText(result), theme, context.isError);
    return resultView((width) => ["", ...markdownRows(theme, text, width)], theme, options.expanded, context.keyHint);
}

/** plan_list: a blank row, then the named plan's task rows, or one plan line each, then any unreadable file. */
function listLines(d: PlanDetails, theme: Theme, width: number): string[] {
    const { plan, list } = d;
    if (plan) return ["", ...plan.tasks.flatMap((task) => taskLines(theme, plan, task, width))];
    return [
        "",
        ...(list?.plans ?? []).map((item) => planSummary(theme, item)),
        ...(list?.unreadable ?? []).map((name) => theme.fg("error", `? ${name} unreadable`)),
    ];
}

/** plan_list's result: the plan it names, or every plan in the mtime order the store returned. */
export function listView(
    result: ToolResult,
    options: { expanded: boolean },
    theme: Theme,
    context: ViewContext,
): Component {
    const d = detailsOf(result, context);
    if (d?.plan || d?.list?.plans.length || d?.list?.unreadable.length)
        return resultView((width) => listLines(d, theme, width), theme, options.expanded, context.keyHint);
    return errorView(resultText(result), theme, context.isError);
}
