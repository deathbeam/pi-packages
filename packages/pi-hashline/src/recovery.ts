import { applyPatch, structuredPatch, type StructuredPatchHunk } from "diff";
import { applyHashlineEdits, computeChangedLineRange, type NoopEdit } from "./hashline";
import { anchorMatchesContent } from "./hashline/apply";
import { computeLineHash, normalizeHashInput } from "./hashline/hash";
import type { Anchor, HashlineEdit } from "./hashline/parse";
import { throwIfAborted } from "./utils";

type SnapToCurrent = {
    snapshotLines: string[];
    currentLines: string[];
    mapped: Array<number | null>;
};

type RelocationResult =
    { status: "relocated"; edits: HashlineEdit[] } | { status: "matched-but-unmapped" } | { status: "unmatched" };

export type StaleEditRecovery = {
    content: string;
    warnings?: string[];
    recoveryWarning: string;
    noopEdits?: NoopEdit[];
    firstChangedLine?: number;
    lastChangedLine?: number;
};

const RECOVERY_WARNING =
    "Recovered stale anchors by matching this edit against a recent read of this file and applying it to the current content. Review the diff to confirm the result.";

/**
 * Source-side lines a hunk searches for: its context lines plus the lines it
 * removes. Added lines consume no source line, so they are not part of it;
 * jsdiff's `\ No newline at end of file` markers are not content either.
 */
function hunkSearchPattern(hunk: StructuredPatchHunk): string[] {
    const pattern: string[] = [];
    for (const line of hunk.lines) {
        if (line.startsWith("+") || line.startsWith("\\")) continue;
        pattern.push(line.slice(1));
    }
    return pattern;
}

/**
 * True when `pattern` occurs at more than one position in `lines`.
 * Overlapping scans count separately: jsdiff may fit a hunk at either one.
 */
function isAmbiguous(lines: readonly string[], pattern: readonly string[]): boolean {
    let seen = 0;
    for (let i = 0; i + pattern.length <= lines.length && seen < 2; i++) {
        let matches = true;
        for (let j = 0; j < pattern.length; j++) {
            if (lines[i + j] !== pattern[j]) {
                matches = false;
                break;
            }
        }
        if (matches) seen++;
    }
    return seen > 1;
}

/**
 * Replay the changes made from `base` to `baseEdited` onto `current`.
 *
 * Returns the merged text, or null when:
 * - a hunk's search window is duplicated in `current` (ambiguous placement),
 * - the patch cannot apply to `current` with fuzzFactor 0, or
 * - the merged result is identical to `current` (nothing new to write).
 */
function threeWayMerge(base: string, baseEdited: string, current: string): string | null {
    const patch = structuredPatch("a", "b", base, baseEdited, "", "", { context: 3 });

    // Refuse ambiguous placement: a duplicated search window means jsdiff could
    // apply the hunk at the wrong occurrence. Failing here surfaces the
    // stale-anchor error instead of writing a plausible-looking wrong edit.
    const currentLines = current.split("\n");
    for (const hunk of patch.hunks) {
        const pattern = hunkSearchPattern(hunk);
        if (pattern.length > 0 && isAmbiguous(currentLines, pattern)) {
            return null;
        }
    }

    const merged = applyPatch(current, patch, { fuzzFactor: 0 });

    if (typeof merged !== "string") {
        return null;
    }

    if (merged === current) {
        return null;
    }

    return merged;
}

function buildLineMapping(snapshot: string, current: string): SnapToCurrent {
    const snapshotLines = snapshot.split("\n");
    const currentLines = current.split("\n");
    const mapped: Array<number | null> = new Array(snapshotLines.length + 1).fill(null);
    let cursorOld = 1;
    let cursorNew = 1;
    for (const hunk of structuredPatch("a", "b", snapshot, current, "", "", { context: 0 }).hunks) {
        const gap = Math.max(0, hunk.oldStart - cursorOld);
        for (let i = 0; i < gap; i++) {
            mapped[cursorOld + i] = cursorNew + i;
        }
        cursorOld += gap;
        cursorOld += hunk.oldLines;
        cursorNew = hunk.newStart - 1 + hunk.newLines + 1;
    }
    while (cursorOld <= snapshotLines.length) {
        mapped[cursorOld] = cursorNew;
        cursorOld++;
        cursorNew++;
    }
    return { snapshotLines, currentLines, mapped };
}

function normalizedWindow(lines: string[], index: number): string {
    function at(i: number): string {
        return normalizeHashInput(i >= 0 && i < lines.length ? lines[i]! : "");
    }
    return `${at(index - 1)}\0${at(index)}\0${at(index + 1)}`;
}

function lineWindowMatchesExactlyOnce(
    snapshotLines: string[],
    index: number,
    currentLines: string[],
    mappedIndex: number,
): boolean {
    const window = normalizedWindow(snapshotLines, index - 1);
    let matchAt = -1;
    let matches = 0;
    for (let i = 0; i < currentLines.length; i++) {
        if (normalizedWindow(currentLines, i) === window) {
            matches++;
            matchAt = i + 1;
            if (matches > 1) return false;
        }
    }
    return matches === 1 && matchAt === mappedIndex;
}

function lineContentUniqueAt(
    snapshotLines: string[],
    index: number,
    currentLines: string[],
    mappedIndex: number,
): boolean {
    const content = normalizeHashInput(snapshotLines[index - 1]!);
    let matchAt = -1;
    let matches = 0;
    for (let i = 0; i < currentLines.length; i++) {
        if (normalizeHashInput(currentLines[i]!) === content) {
            matches++;
            matchAt = i + 1;
            if (matches > 1) return false;
        }
    }
    return matches === 1 && matchAt === mappedIndex;
}

function isUnambiguousMappedAnchor(map: SnapToCurrent, oldLine: number, newLine: number): boolean {
    return (
        lineWindowMatchesExactlyOnce(map.snapshotLines, oldLine, map.currentLines, newLine) ||
        lineContentUniqueAt(map.snapshotLines, oldLine, map.currentLines, newLine)
    );
}

function anchoredLines(edit: HashlineEdit): { pos?: Anchor; end?: Anchor } {
    if (edit.op === "replace") return { pos: edit.pos, end: edit.end };
    return { pos: edit.pos };
}

function updateAnchor(anchor: Anchor, line: number, currentLines: string[]): Anchor {
    return {
        ...anchor,
        line,
        hash: computeLineHash(currentLines, line - 1),
    };
}

function relocateEdit(edit: HashlineEdit, map: SnapToCurrent): HashlineEdit | null {
    const { pos, end } = anchoredLines(edit);
    if (!pos) return edit;
    if (!anchorMatchesContent(map.snapshotLines.join("\n"), pos)) return null;
    if (end && !anchorMatchesContent(map.snapshotLines.join("\n"), end)) return null;

    const newPosLine = map.mapped[pos.line];
    if (newPosLine == null) return null;
    if (map.currentLines[newPosLine - 1] !== map.snapshotLines[pos.line - 1]) return null;
    if (!isUnambiguousMappedAnchor(map, pos.line, newPosLine)) return null;

    let newEndLine: number | undefined;
    if (end) {
        const mappedEnd = map.mapped[end.line];
        if (mappedEnd == null) return null;
        if (map.currentLines[mappedEnd - 1] !== map.snapshotLines[end.line - 1]) return null;
        if (!isUnambiguousMappedAnchor(map, end.line, mappedEnd)) return null;
        if (mappedEnd < newPosLine) return null;
        for (let line = pos.line; line <= end.line; line++) {
            const mappedLine = map.mapped[line];
            if (mappedLine == null || mappedLine !== newPosLine + (line - pos.line)) return null;
            if (map.currentLines[mappedLine - 1] !== map.snapshotLines[line - 1]) return null;
        }
        newEndLine = mappedEnd;
    }

    const newPos = updateAnchor(pos, newPosLine, map.currentLines);
    const newEnd = end && newEndLine !== undefined ? updateAnchor(end, newEndLine, map.currentLines) : undefined;
    switch (edit.op) {
        case "replace":
            return { ...edit, pos: newPos, ...(newEnd ? { end: newEnd } : {}) };
        default:
            return { ...edit, pos: newPos };
    }
}

/** Relocate anchored edits onto current content using older snapshots, per edit. */
function relocateEditsToCurrent(
    current: string,
    snapshots: readonly string[],
    edits: HashlineEdit[],
): RelocationResult {
    let matched = false;
    const relocated: HashlineEdit[] = [];
    const maps = new Map<string, SnapToCurrent>();

    for (const edit of edits) {
        const anchors = anchoredLines(edit);
        const presentAnchors = [anchors.pos, anchors.end].filter((a): a is Anchor => a !== undefined);
        if (presentAnchors.every((anchor) => anchorMatchesContent(current, anchor))) {
            relocated.push(edit);
            continue;
        }

        let placed = false;
        for (const snapshot of snapshots) {
            if (!presentAnchors.every((anchor) => anchorMatchesContent(snapshot, anchor))) continue;
            matched = true;
            let map = maps.get(snapshot);
            if (!map) {
                map = buildLineMapping(snapshot, current);
                maps.set(snapshot, map);
            }
            const next = relocateEdit(edit, map);
            if (next) {
                relocated.push(next);
                placed = true;
                break;
            }
        }
        if (!placed) return matched ? { status: "matched-but-unmapped" } : { status: "unmatched" };
    }

    return { status: "relocated", edits: relocated };
}

/** Replay a stale edit against recent read snapshots and merge it onto current content. */
export function recoverStaleEdits(
    current: string,
    snapshots: readonly string[],
    edits: HashlineEdit[],
    primaryError: unknown,
    signal?: AbortSignal,
): StaleEditRecovery {
    const primaryMessage = primaryError instanceof Error ? primaryError.message : "";
    const isStale = primaryMessage.startsWith("[E_STALE_ANCHOR]");
    let anyAnchorValid = false;

    const relocation = relocateEditsToCurrent(current, snapshots, edits);
    if (relocation.status === "matched-but-unmapped") {
        anyAnchorValid = true;
    }
    if (relocation.status === "relocated") {
        let relocatedResult: ReturnType<typeof applyHashlineEdits>;
        try {
            relocatedResult = applyHashlineEdits(current, relocation.edits, signal);
        } catch (error) {
            if (signal?.aborted) throwIfAborted(signal);
            throw error;
        }
        if (relocatedResult.content !== current) {
            return {
                content: relocatedResult.content,
                warnings: relocatedResult.warnings,
                recoveryWarning: RECOVERY_WARNING,
                noopEdits: relocatedResult.noopEdits,
                firstChangedLine: relocatedResult.firstChangedLine,
                lastChangedLine: relocatedResult.lastChangedLine,
            };
        }
    }

    for (const snapshot of snapshots) {
        let snapshotResult: ReturnType<typeof applyHashlineEdits>;
        try {
            snapshotResult = applyHashlineEdits(snapshot, edits, signal);
        } catch {
            if (signal?.aborted) throwIfAborted(signal);
            continue;
        }

        anyAnchorValid = true;

        // 3-way merge: base=snapshot, base-edited=snapshotResult, current=live.
        const merged = threeWayMerge(snapshot, snapshotResult.content, current);
        if (merged === null) {
            continue;
        }

        const mergedRange = computeChangedLineRange(current, merged);

        return {
            content: merged,
            warnings: snapshotResult.warnings,
            recoveryWarning: RECOVERY_WARNING,
            noopEdits: snapshotResult.noopEdits,
            firstChangedLine: mergedRange?.firstChangedLine,
            lastChangedLine: mergedRange?.lastChangedLine,
        };
    }

    if (!isStale) {
        throw primaryError;
    }

    const suffix = anyAnchorValid
        ? "\n(Recovery attempted: your anchors match an older read of this file, but replaying that edit conflicts with changes made since. Re-read only the affected range to get current anchors.)"
        : "\n(Your anchors do not match any recent read of this file — they may be from a stale context or copied incorrectly. Re-read only the affected range before editing.)";
    throw new Error(`${(primaryError as Error).message}${suffix}`);
}
