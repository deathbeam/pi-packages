import { rawKeyHint, getMarkdownTheme, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
    Box,
    Markdown,
    Text,
    type Component,
    type Keybinding,
    type KeybindingsManager,
    matchesKey,
    type TuiMouseEvent,
    truncateToWidth,
    visibleWidth,
} from "@earendil-works/pi-tui";
import { hardBreaks } from "@deathbeam/pi-shared";
import { planSummary, statusText, taskLines } from "./format.ts";
import {
    nextTask,
    noteItem,
    planCount,
    planStatus,
    type Plan,
    type PlanList,
    type PlanStatus,
    type PlanTask,
} from "./store.ts";

type PlansScreenOptions = {
    plans: Plan[];
    unreadable: string[];
    selected?: string;
    theme: Theme;
    keys: KeybindingsManager;
    /** Terminal rows, read per frame. */
    height: () => number;
    onClose: () => void;
    /** Enter on a plan closes the inspector and runs it in a fresh session; absent, Enter does nothing. */
    onRun?: (plan: Plan) => void;
    requestRender: () => void;
};

type Focus = "list" | "detail";

/** Fixed rows: title, top rule, bottom rule, footer. */
const CHROME_ROWS = 4;
/** Rows the sidebar gives each plan, like pi-delegate's job rows: the id line, the title, the progress. */
const SIDEBAR_ROWS = 3;
/** Rendered markdown by theme, then width and text; cleared by invalidate() and on a width change. */
const MARKDOWN_CACHE = new WeakMap<Theme, Map<string, string[]>>();

function hint(keys: KeybindingsManager, ids: Keybinding[], description: string): string {
    return rawKeyHint(ids.flatMap((id) => keys.getKeys(id)).join("/"), description);
}

/** Markdown rendered at one width, cached per theme: render() runs every frame and contexts can be long. */
function markdown(theme: Theme, text: string, width: number): string[] {
    let cache = MARKDOWN_CACHE.get(theme);
    if (!cache) MARKDOWN_CACHE.set(theme, (cache = new Map()));
    const key = `${width} ${text}`;
    let lines = cache.get(key);
    if (!lines) {
        const component = new Markdown(hardBreaks(text), 0, 0, getMarkdownTheme(), {
            color: (t) => theme.fg("text", t),
        });
        // Markdown pads every row to its width; the pane pads again, so trim before composing.
        lines = component.render(Math.max(1, width)).map((line) => line.trimEnd());
        while (lines.length && !lines[0]) lines.shift();
        while (lines.length && !lines.at(-1)) lines.pop();
        cache.set(key, lines);
    }
    return lines;
}

/** A section heading: the word in accent on a rule to the pane edge. */
function section(theme: Theme, word: string, width: number): string {
    const head = `${theme.bold(theme.fg("accent", word))} `;
    const rule = "─".repeat(Math.max(0, width - visibleWidth(head)));
    return head + theme.fg("borderMuted", rule);
}

/** A blank row, the field's accent label on a line of its own, then its value at column 0. */
function field(theme: Theme, label: string, value: string, width: number): string[] {
    return ["", theme.fg("accent", label), ...markdown(theme, value, width)];
}

/** pi-delegate's tool rows tint a job by status; a task uses the same pi background tokens. */
function blockBg(theme: Theme, status: PlanStatus): (text: string) => string {
    const bg = {
        in_progress: "toolPendingBg",
        blocked: "toolErrorBg",
        completed: "toolSuccessBg",
        cancelled: "userMessageBg",
        pending: "userMessageBg",
    } as const;
    return (text) => theme.bg(bg[status], text);
}

/** One task as a full-width block tinted by its status, like pi-delegate's transcript entries. */
function taskBlock(
    plan: Plan,
    task: PlanTask,
    theme: Theme,
    width: number,
    current: boolean,
    expanded: boolean,
): string[] {
    const inner = Math.max(1, width - 2);
    const groups = [
        taskLines(theme, plan, task, inner, current),
        ...(expanded
            ? [
                  field(theme, "Goal", task.goal, inner),
                  ...(task.detail ? [field(theme, "Detail", task.detail, inner)] : []),
                  ...(task.notes.length ? [field(theme, "Notes", task.notes.join("\n\n"), inner)] : []),
              ]
            : []),
    ];
    // Same padding as pi's tool-call boxes: one column each side, one row above and below.
    const box = new Box(1, 1, blockBg(theme, task.status));
    // field() leads each group with its blank row, so the groups stay one blank apart.
    box.addChild(new Text(groups.flat().join("\n"), 0, 0));
    // pi-delegate puts one blank row above each block.
    return ["", ...box.render(width)];
}

/** Collapsed, the outline: the plan's goal and one block per task; the expansion adds every task's fields and the plan's prose. */
function taskRows(plan: Plan, theme: Theme, width: number, expanded: boolean): string[] {
    const current = plan.tasks.find((task) => task.status === "in_progress") ?? nextTask(plan);
    const blocks = plan.tasks.flatMap((task) => taskBlock(plan, task, theme, width, task === current, expanded));
    const notes = plan.notes.flatMap(noteItem).join("\n");
    return [
        section(theme, "Goal", width),
        ...markdown(theme, plan.goal, width),
        "",
        section(theme, "Tasks", width),
        ...blocks,
        ...(expanded ? ["", section(theme, "Detail", width), ...markdown(theme, plan.detail, width)] : []),
        ...(expanded && notes ? ["", section(theme, "Notes", width), ...markdown(theme, notes, width)] : []),
    ].map((line) => truncateToWidth(line, width, "…", true));
}

/** Three rows per plan like pi-delegate's job rows: the cursor, glyph and id, then the title and progress muted below. */
function sidebarRows(
    plans: Plan[],
    unreadable: string[],
    cursor: number,
    focus: Focus,
    theme: Theme,
    width: number,
    height: number,
): { lines: string[]; indexes: (number | undefined)[] } {
    const row = (text: string) =>
        truncateToWidth(text, Math.max(0, width - 1), "…", true) + theme.fg("borderMuted", "│");
    // Unreadable files take the rows under the plans, so the window shrinks by their count.
    const visible = Math.max(1, Math.floor((height - unreadable.length) / SIDEBAR_ROWS));
    const start = Math.max(0, Math.min(cursor - Math.floor(visible / 2), plans.length - visible));
    const shown = plans.slice(start, start + visible).flatMap((plan, offset) => {
        const index = start + offset;
        // The cursor dims while the detail pane takes the keys, so the user sees which pane is live.
        const mark = index === cursor ? theme.fg(focus === "list" ? "accent" : "muted", "›") : " ";
        const below = (text: string) => ({ line: row(theme.fg("muted", `    ${text}`)), index });
        return [
            { line: row(`${mark} ${statusText(theme, planStatus(plan))} ${theme.fg("accent", plan.id)}`), index },
            below(plan.title),
            below(planCount(plan)),
        ];
    });
    const broken = unreadable.map((file) => ({
        line: row(theme.fg("error", `  ? ${file} unreadable`)),
        index: undefined,
    }));
    const fit = [...shown, ...broken].slice(0, height);
    return {
        lines: [...fit.map((item) => item.line), ...Array(Math.max(0, height - fit.length)).fill(row(""))],
        indexes: fit.map((item) => item.index),
    };
}

/** The /plan screen, laid out like pi-delegate's: the plans on the left, the selected one's tasks on the right. */
export class PlansScreen implements Component {
    private readonly options: PlansScreenOptions;
    private index: number;
    private focus: Focus = "list";
    private top = 0;
    private expanded = false;
    private lastBody = { height: 0, total: 0 };
    private lastIndexes: (number | undefined)[] = [];
    private lastSidebar = 0;
    private lastWidth = 0;

    constructor(options: PlansScreenOptions) {
        this.options = options;
        const found = options.selected ? options.plans.findIndex((plan) => plan.id === options.selected) : -1;
        this.index = Math.max(0, found);
    }

    invalidate() {
        MARKDOWN_CACHE.delete(this.options.theme);
    }

    render(width: number): string[] {
        const { plans, unreadable, theme, height, keys } = this.options;
        const rows = Math.max(0, height());
        const body = Math.max(0, rows - CHROME_ROWS);
        const sidebarWidth = Math.min(40, Math.max(16, Math.floor(width * 0.35)), Math.max(1, width - 2));
        const detailWidth = Math.max(1, width - sidebarWidth - 1);
        this.lastSidebar = sidebarWidth;
        const row = (text: string, columns = width) => truncateToWidth(text, columns, "…", true);
        const list = this.focus === "list";
        const title = row(
            `${theme.fg(list ? "accent" : "muted", list ? "[Plans]" : "Plans")}  ` +
                `${theme.fg(list ? "muted" : "accent", list ? "Tasks" : "[Tasks]")}` +
                theme.fg("dim", ` · ${plans.length + unreadable.length} in .pi/plans`),
        );
        const rule = theme.fg("borderMuted", "─".repeat(Math.max(0, width)));
        // Always-on keys first, so the pane's own hints can spill off a narrow line.
        const paneHints = list
            ? hint(keys, ["tui.select.up", "tui.select.down"], "select plan")
            : `${hint(keys, ["tui.select.up", "tui.select.down"], "scroll")} · ${hint(keys, ["tui.altScreen.pageUp", "tui.altScreen.pageDown"], "page")}`;
        const footer = row(
            theme.fg(
                "dim",
                [
                    rawKeyHint("←/→", "pane"),
                    hint(keys, ["tui.select.cancel"], "close"),
                    hint(keys, ["app.tools.expand"], this.expanded ? "collapse" : "expand"),
                    hint(keys, ["tui.select.confirm"], "run"),
                    paneHints,
                ].join(" · "),
            ),
        );
        const plan = plans[this.index];
        const sidebar = sidebarRows(plans, unreadable, this.index, this.focus, theme, sidebarWidth, body);
        this.lastIndexes = sidebar.indexes;
        const detail = plan
            ? this.detail(plan, detailWidth, body)
            : [row(theme.fg("muted", "No readable plans."), detailWidth)];
        return [title, rule, ...sidebar.lines.map((line, index) => `${line} ${detail[index] ?? ""}`), rule, footer];
    }

    handleInput(data: string): void {
        const { keys, onClose, onRun } = this.options;
        const detail = this.focus === "detail";
        if (keys.matches(data, "tui.select.cancel")) onClose();
        else if (keys.matches(data, "tui.select.confirm")) {
            const plan = this.options.plans[this.index];
            // The dialog cannot show over the fullscreen overlay, so close first; onRun asks it in runPlan.
            if (plan && onRun) {
                onClose();
                onRun(plan);
                return;
            }
        } else if (matchesKey(data, "left")) this.focus = "list";
        else if (matchesKey(data, "right")) this.focus = "detail";
        else if (keys.matches(data, "app.tools.expand")) {
            this.expanded = !this.expanded;
            this.top = 0;
        } else if (detail && keys.matches(data, "tui.altScreen.pageUp")) this.scroll(-this.pageSize());
        else if (detail && keys.matches(data, "tui.altScreen.pageDown")) this.scroll(this.pageSize());
        else if (detail && keys.matches(data, "tui.altScreen.top")) this.top = 0;
        else if (detail && keys.matches(data, "tui.altScreen.bottom")) this.top = Infinity;
        else if (keys.matches(data, "tui.select.up")) this.move(-1);
        else if (keys.matches(data, "tui.select.down")) this.move(1);
        this.options.requestRender();
    }

    // Fullscreen turns on mouse tracking, so the wheel arrives here instead of as arrow keys.
    handleMouse(event: TuiMouseEvent) {
        if (event.type === "wheel" && event.wheelDelta) {
            if (event.x < this.lastSidebar) this.select(event.wheelDelta < 0 ? -1 : 1);
            else this.scroll(event.wheelDelta);
        } else if (event.type === "click" && event.button === "left" && event.x < this.lastSidebar) {
            const target = this.lastIndexes[event.y - 2];
            if (event.y < 2 || event.y - 2 >= this.lastBody.height || target === undefined) return;
            this.index = target;
            this.top = 0;
        } else if (event.type === "click" && event.button === "left") this.focus = "detail";
        else return;
        this.options.requestRender();
        return { handled: true };
    }

    /** The right pane: the plan's header stays put over the goal, tasks and detail, with a scroll counter below. */
    private detail(plan: Plan, width: number, body: number): string[] {
        const { theme } = this.options;
        if (this.lastWidth !== width) {
            this.lastWidth = width;
            MARKDOWN_CACHE.delete(theme);
        }
        const blocked = plan.tasks.some((task) => task.status === "blocked") ? " · blocked" : "";
        const header = planSummary(theme, plan) + (blocked ? theme.fg("muted", blocked) : "");
        const height = Math.max(0, body - 2);
        const all = taskRows(plan, theme, width, this.expanded);
        const start = Math.min(this.top, Math.max(0, all.length - height));
        this.top = start;
        this.lastBody = { height, total: all.length };
        const shown = all.slice(start, start + height);
        const counter = theme.fg(
            "muted",
            shown.length ? `${start + 1}–${start + shown.length}/${all.length}` : `0/${all.length}`,
        );
        // Right-aligned like pi-delegate's counter; every row is padded so the pane's right edge holds still.
        const tail = " ".repeat(Math.max(0, width - visibleWidth(counter))) + counter;
        return [header, ...shown, ...Array(Math.max(0, height - shown.length)).fill(""), tail].map((line) =>
            truncateToWidth(line, width, "…", true),
        );
    }

    // Detail focus scrolls by a line; list focus moves the cursor.
    private move(step: number) {
        if (this.focus === "detail") this.scroll(step);
        else this.select(step);
    }

    private select(step: number) {
        this.index = Math.max(0, Math.min(this.options.plans.length - 1, this.index + step));
        this.top = 0;
    }

    // pi's alt-screen viewport pages by a window height minus a small overlap.
    private pageSize() {
        return Math.max(1, this.lastBody.height - 4);
    }

    private scroll(delta: number) {
        const maxTop = Math.max(0, this.lastBody.total - this.lastBody.height);
        this.top = Math.max(0, Math.min(maxTop, this.top + delta));
    }
}

export function openPlans(
    ctx: ExtensionContext,
    list: PlanList,
    selected: string | undefined,
    onRun?: (plan: Plan) => void,
): Promise<void> {
    const screen = { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", row: 0, col: 0 } } as const;
    return ctx.ui.custom<void>(
        (tui, theme, keys, done) =>
            new PlansScreen({
                plans: list.plans,
                unreadable: list.unreadable,
                selected,
                theme,
                keys,
                height: () => tui.terminal.rows,
                onClose: () => done(undefined),
                onRun,
                requestRender: () => tui.requestRender(),
            }),
        screen,
    );
}
