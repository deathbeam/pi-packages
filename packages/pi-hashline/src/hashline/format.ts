/**
 * Format helpers: hashline region rendering, affected-line range, changed-line range.
 *
 * Vendored & adapted from oh-my-pi (MIT, github.com/can1357/oh-my-pi).
 */

import { computeLineHash, HASH_LENGTH, NIBBLE_STR } from "./hash";
import { structuredPatch } from "diff";

/** Matches a rendered anchor prefix, e.g. ` 12#ABC:`. */
const ANCHOR_PREFIX_RE = new RegExp(`^(\\s*\\d+#[${NIBBLE_STR}]{${HASH_LENGTH}}:)`);

const ANCHOR_CONTEXT_LINES = 2;
const ANCHOR_MAX_OUTPUT_LINES = 12;

/** Strip ANSI escapes and unsafe control/format characters before terminal rendering. */
export function sanitizeOutput(text: string): string {
    return text
        .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufff9-\ufffb]/g, "");
}

/**
 * Strip hashline display prefixes from annotated text, e.g. ` 12#ABC:const x`
 * becomes `const x`. The prefixes are model-facing (read/grep output keeps
 * them); TUI rendering drops them so the view matches pi's built-in tools.
 */
export function stripHashlinePrefixes(text: string): string {
    return text
        .split("\n")
        .map((line) => line.replace(ANCHOR_PREFIX_RE, ""))
        .join("\n");
}

// Drop split("\n")'s trailing sentinel on newline-terminated text.
export function splitVisibleLines(text: string): string[] {
    if (text.length === 0) {
        return [];
    }
    const lines = text.split("\n");
    return text.endsWith("\n") ? lines.slice(0, -1) : lines;
}

/** Trim trailing blank lines, then split off the last `noticeCount` lines. */
export function splitTrailingNotices(lines: string[], noticeCount: number): string[] {
    while (lines.at(-1) === "") lines.pop();
    const count = Math.min(noticeCount, lines.length);
    const notices = count ? lines.splice(-count) : [];
    if (count && lines.at(-1) === "") lines.pop();
    return notices;
}

/**
 * Compute the post-edit line range covering changed lines plus context.
 * Returns null if the range (with context) exceeds the output budget,
 * signalling that the LLM should re-read instead.
 */
export function computeAffectedLineRange(
    firstChangedLine: number | undefined,
    lastChangedLine: number | undefined,
    resultLineCount: number,
): { start: number; end: number } | null {
    if (firstChangedLine === undefined || lastChangedLine === undefined) {
        return null;
    }

    const start = Math.max(1, firstChangedLine - ANCHOR_CONTEXT_LINES);
    const end = Math.min(resultLineCount, lastChangedLine + ANCHOR_CONTEXT_LINES);

    if (end - start + 1 > ANCHOR_MAX_OUTPUT_LINES) {
        return null;
    }

    return { start, end };
}

export function formatHashlineRegion(fileLines: readonly string[], startLine: number, endLine: number): string {
    const lineNumberWidth = String(endLine).length;
    const out: string[] = [];
    for (let lineNum = startLine; lineNum <= endLine; lineNum++) {
        const line = fileLines[lineNum - 1]!;
        const hash = computeLineHash(fileLines, lineNum - 1);
        const paddedLineNumber = String(lineNum).padStart(lineNumberWidth, " ");
        out.push(`${paddedLineNumber}#${hash}:${line}`);
    }
    return out.join("\n");
}

/**
 * First/last changed line in `result` from jsdiff hunks with no context,
 * clamped to its lines so a deletion at EOF points at the last surviving line.
 */
export function computeChangedLineRange(
    original: string,
    result: string,
): { firstChangedLine: number; lastChangedLine: number } | null {
    if (original === result) return null;
    const hunks = structuredPatch("a", "b", original, result, "", "", { context: 0 }).hunks;
    if (hunks.length === 0) return null;
    const maxLine = Math.max(1, splitVisibleLines(result).length);
    const first = hunks[0]!;
    const last = hunks.at(-1)!;
    return {
        firstChangedLine: Math.min(Math.max(first.newStart, 1), maxLine),
        lastChangedLine: Math.min(Math.max(last.newStart + Math.max(last.newLines, 1) - 1, 1), maxLine),
    };
}
