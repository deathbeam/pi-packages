import { getMarkdownTheme, type KeybindingHints, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Markdown, Spacer, TruncatedText, truncateToWidth } from "@earendil-works/pi-tui";

/** One glyph and color per status, shared by pi-delegate's jobs and pi-plan's tasks. */
export const STATUS_STYLE = {
    running: { glyph: "◐", color: "warning" },
    done: { glyph: "✓", color: "success" },
    failed: { glyph: "✗", color: "error" },
    interrupted: { glyph: "⏸", color: "warning" },
    cancelled: { glyph: "✗", color: "muted" },
    pending: { glyph: "○", color: "muted" },
    in_progress: { glyph: "◐", color: "warning" },
    completed: { glyph: "✓", color: "success" },
    blocked: { glyph: "✗", color: "error" },
} as const;

/** Rows a collapsed tool result shows before the expand hint. */
export const COLLAPSED_LINES = 10;

/** pi's built-in expand hint; callers place it on its own row, so it carries no leading newline. */
export function moreLines(theme: Theme, hidden: number, keyHint: KeybindingHints["keyHint"]): string {
    return `${theme.fg("muted", `... (${hidden} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

/** Caps a preview at `maxLines`; callers report the hidden count their own way. */
export function capLines<T>(lines: readonly T[], maxLines: number): { shown: T[]; hidden: number } {
    return { shown: lines.slice(0, maxLines), hidden: Math.max(0, lines.length - maxLines) };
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

/** Markdown as trimmed rows: rendering pads every row to the width and colors it, so the padding goes. */
export function markdownRows(text: string, width: number, color?: (text: string) => string): string[] {
    return new Markdown(hardBreaks(text), 0, 0, getMarkdownTheme(), color ? { color } : undefined)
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

/** A tool call's block: its bold name with the identity beside it, then the capped markdown body under it. */
function toolLayout(
    toolName: string,
    identity: string,
    body: string,
    maxLines: number,
    theme: Theme,
    expanded: boolean,
    keyHint: KeybindingHints["keyHint"],
): Component {
    const container = new Container();
    if (toolName)
        container.addChild(
            new TruncatedText(`${theme.fg("toolTitle", theme.bold(toolName))}${identity ? ` ${identity}` : ""}`),
        );
    if (!body.trim()) return container;
    if (toolName) container.addChild(new Spacer(1));
    container.addChild(
        cappedRows((width) => markdownRows(body, width), expanded ? Infinity : maxLines, theme, keyHint),
    );
    return container;
}

type CallRenderContext = { expanded: boolean; keyHint: KeybindingHints["keyHint"]; cwd?: string };

/** The renderCall a tool family shares: the identity beside the name, the model's own markdown under it. */
export function callRenderer(
    toolName: string,
    identity: (args: any, theme: Theme, context: CallRenderContext) => string,
    body: (args: any, theme: Theme, context: CallRenderContext) => string = () => "",
    maxLines = COLLAPSED_LINES,
) {
    return (args: any, theme: Theme, context: CallRenderContext) =>
        toolLayout(
            toolName,
            identity(args, theme, context),
            body(args, theme, context),
            maxLines,
            theme,
            context.expanded,
            context.keyHint,
        );
}

/** The call line of a search tool: its bold name, the quoted query, then ` label value` for every present option. */
export function formatSearchCall(
    theme: Theme,
    toolName: string,
    query: string | undefined,
    options: readonly (readonly [string, string | undefined])[],
): string {
    let text = theme.fg("toolTitle", theme.bold(toolName));
    if (query !== undefined) text += " " + theme.fg("accent", `"${query}"`);
    for (const [label, value] of options) if (value !== undefined) text += theme.fg("toolOutput", ` ${label} ${value}`);
    return text;
}
