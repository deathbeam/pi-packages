import type { KeybindingHints, Theme } from "@earendil-works/pi-coding-agent";
import { Text, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { argText, cappedRows, markdownRows, resultText } from "@deathbeam/pi-shared";
import { planCount, planStatus, type Plan, type PlanList, type PlanStatus, type PlanTask } from "./store.ts";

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

/** An unknown status (an old session's result, a hand-edited file) shows as its raw value rather than crashing pi. */
export function statusText(theme: Theme, status: PlanStatus): string {
    const style = STATUS[status];
    return style ? theme.fg(style.color, style.glyph) : theme.fg("muted", String(status));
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

/** `◐ foo Add widget 2/5`: the plan line every surface shows: tool result footer and inspector header. */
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

/** The present parts, a blank row between them: a call body never shows a gap for what the model omitted. */
export function blocks(parts: string[]): string[] {
    return parts.filter((part) => part.trim()).flatMap((part, index) => (index ? ["", part] : [part]));
}

/** pi styles errors itself, but a custom renderer replaces that default, so keep its look. */
function errorView(body: string, theme: Theme, isError: boolean): Component {
    const mark = statusText(theme, isError ? "blocked" : "completed");
    const text = theme.fg(isError ? "error" : "toolOutput", body || "(no output)");
    return new Text(`\n${mark} ${text}`, 0, 0);
}

/** A failed call carries no details to render; the views fall back to the model's text. */
function detailsOf(result: ToolResult, context: ViewContext): PlanDetails | undefined {
    return context.isError ? undefined : (result.details as PlanDetails | undefined);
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
    return cappedRows(
        (width) => updateLines(plan, d?.id, d?.note, theme, width),
        options.expanded ? Infinity : COLLAPSED_LINES + 1,
        theme,
        context.keyHint,
    );
}

/** plan and plan_get return markdown: the plan header, or the plan heading line and the task's brief. */
export function markdownView(
    result: ToolResult,
    options: { expanded: boolean },
    theme: Theme,
    context: ViewContext,
): Component {
    const d = detailsOf(result, context);
    const text = d?.text;
    if (!text) return errorView(resultText(result), theme, context.isError);
    return cappedRows(
        (width) => ["", ...markdownRows(text, width)],
        options.expanded ? Infinity : COLLAPSED_LINES + 1,
        theme,
        context.keyHint,
    );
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
        return cappedRows(
            (width) => listLines(d, theme, width),
            options.expanded ? Infinity : COLLAPSED_LINES + 1,
            theme,
            context.keyHint,
        );
    return errorView(resultText(result), theme, context.isError);
}
