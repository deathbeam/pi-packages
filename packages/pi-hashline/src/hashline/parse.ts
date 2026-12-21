/**
 * Parsing: prefix regexes, anchor ref parsing, edit item validation, resolveEditAnchors.
 *
 * Vendored & adapted from oh-my-pi (MIT, github.com/can1357/oh-my-pi).
 */

import { NIBBLE_STR, HASH_ALPHABET_RE, HASH_LENGTH } from "./hash";

export type Anchor = { line: number; hash: string; textHint?: string };
export type HashlineEdit =
    | { op: "replace"; pos: Anchor; end?: Anchor; lines: string[] }
    | { op: "append"; pos?: Anchor; lines: string[] }
    | { op: "prepend"; pos?: Anchor; lines: string[] };

export type HashlineToolEdit = {
    op: string;
    pos?: string;
    end?: string;
    lines?: string[];
};

/** Example anchor used in error messages; 3 characters from the alphabet. */
const EXAMPLE_ANCHOR = "5#MQQ";

/** Reject copied numbered anchors; bare headings and diff lines may be real content. */
const DISPLAY_HASH_QUANT = `[${NIBBLE_STR}]{${HASH_LENGTH}}`;
const DISPLAY_PREFIX_RE = new RegExp(`^\\s*\\d+\\s*#\\s*${DISPLAY_HASH_QUANT}:`, "i");
const DISPLAY_PREFIX_PLUS_RE = new RegExp(`^\\+\\s*\\d+\\s*#\\s*${DISPLAY_HASH_QUANT}:`, "i");

/**
 * Bare hashline prefix: a hash followed by ":" with no "LINE#" part
 * (e.g. "MQQ:### heading"). Capture group 1 is the hash.
 *
 * This is the partial-hash failure mode: the model copies a hash it saw in
 * `read` output into the line content but drops the "LINE#" part. A single
 * such line is genuinely ambiguous; short uppercase keys and abbreviations
 * are legitimate content, so it is never rejected on shape alone.
 * Disambiguation happens against the file's actual hash set in
 * `warnBareHashPrefixLines`.
 */
export const BARE_PREFIX_RE = new RegExp(`^\\s*([${NIBBLE_STR}]{${HASH_LENGTH}}):`, "i");

const ITEM_KEYS = new Set(["op", "pos", "end", "lines"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse JSON-string edits and strip scalar null or "null" pos/end anchors on
 * copies, leaving arrays for schema validation to reject. Then reject null
 * "lines" payloads: coercion turns null into ["null"], which passes
 * validation and would write the literal text "null" into the file.
 */
function coerceEditsArray(edits: unknown): unknown {
    let parsed: unknown = edits;
    if (typeof parsed === "string") {
        try {
            const json: unknown = JSON.parse(parsed);
            if (Array.isArray(json)) {
                parsed = json;
            }
        } catch {
            // Leave malformed input intact for validation's more precise error.
        }
    }
    if (!Array.isArray(parsed)) {
        return parsed;
    }
    return parsed.map((edit, index) => {
        if (!isRecord(edit)) {
            return edit;
        }
        const copy: Record<string, unknown> = { ...edit };
        for (const key of ["pos", "end"]) {
            if (copy[key] === null || copy[key] === "null") {
                delete copy[key];
            }
        }
        if (copy.lines === null) {
            throw new Error(`Edit ${index}: "lines" is null. "lines" is required content; provide an array of lines.`);
        }
        return copy;
    });
}

/** prepareArguments runs before Pi validation: accept file_path and JSON-string edits,
 * reject null "lines" payloads, but leave text-replace payloads for the anchor-guidance error. */
export function normalizeEditRequest(input: unknown): unknown {
    if (!isRecord(input)) {
        return input;
    }

    const record: Record<string, unknown> = { ...input };

    if (typeof record.path !== "string" && typeof record.file_path === "string") {
        record.path = record.file_path;
        delete record.file_path;
    }

    if (Object.hasOwn(record, "edits")) {
        record.edits = coerceEditsArray(record.edits);
    }

    return record;
}

/**
 * Validate an anchor's hash for the fixed session length. Returns an error
 * message, or null when the hash is well-formed.
 */
function diagnoseHash(ref: string, hash: string): string | null {
    if (hash.length !== HASH_LENGTH) {
        return `[E_BAD_REF] Invalid line reference "${ref}": hash must be exactly ${HASH_LENGTH} characters from ${NIBBLE_STR} (e.g. "${EXAMPLE_ANCHOR}").`;
    }
    if (!HASH_ALPHABET_RE.test(hash)) {
        return `[E_BAD_REF] Invalid line reference "${ref}": hash uses invalid characters, hashes use alphabet ${NIBBLE_STR} only.`;
    }
    return null;
}

function diagnoseLineRef(ref: string): string {
    const trimmed = ref.trim();
    const core = ref.replace(/^\s*[>+-]*\s*/, "").trim();

    if (!core.length) {
        return `[E_BAD_REF] Invalid line reference "${ref}". Expected "LINE#HASH" (e.g. "${EXAMPLE_ANCHOR}").`;
    }
    if (/^\d+\s*$/.test(core)) {
        return `[E_BAD_REF] Invalid line reference "${ref}": missing hash, use "LINE#HASH" from read output (e.g. "${EXAMPLE_ANCHOR}").`;
    }
    if (/^\d+\s*:/.test(core)) {
        return `[E_BAD_REF] Invalid line reference "${ref}": wrong separator, use "LINE#HASH" instead of "LINE:...".`;
    }

    const hashMatch = core.match(/^(\d+)\s*#\s*([^\s:]+)(?:\s*:.*)?$/);
    if (hashMatch) {
        const line = Number.parseInt(hashMatch[1]!, 10);
        const hash = hashMatch[2]!;
        if (line < 1) {
            return `[E_BAD_REF] Line number must be >= 1, got ${line} in "${ref}".`;
        }
        const hashError = diagnoseHash(ref, hash);
        if (hashError) {
            return hashError;
        }
    }

    const missingHashMatch = core.match(/^(\d+)\s*#\s*$/);
    if (missingHashMatch) {
        return `[E_BAD_REF] Invalid line reference "${ref}": missing hash after "#", use "LINE#HASH" from read output.`;
    }

    if (/^0+\s*#/.test(core)) {
        return `[E_BAD_REF] Line number must be >= 1, got 0 in "${ref}".`;
    }

    return `[E_BAD_REF] Invalid line reference "${trimmed || ref}". Expected "LINE#HASH" (e.g. "${EXAMPLE_ANCHOR}").`;
}

// Parses LINE#HASH format, tolerating leading ">+-" and whitespace (from
// mismatch/diff display) and an optional trailing ":content" display suffix,
// which is preserved as `textHint` for fuzzy anchor validation.
function parseAnchorRef(ref: string): Anchor {
    const core = ref.replace(/^\s*[>+-]*\s*/, "").trimEnd();
    const match = core.match(/^([0-9]+)\s*#\s*([^\s:]+)(?:\s*:(.*))?$/s);
    if (!match) {
        throw new Error(diagnoseLineRef(ref));
    }

    const line = Number.parseInt(match[1]!, 10);
    if (line < 1) {
        throw new Error(`[E_BAD_REF] Line number must be >= 1, got ${line} in "${ref}".`);
    }

    const hash = match[2]!.toUpperCase();
    const hashError = diagnoseHash(ref, hash);
    if (hashError) {
        throw new Error(hashError);
    }

    // A bare trailing colon carries no content hint; treating "" as a hint
    // would veto every non-blank line even when the hash matches.
    const textHint = match[3] !== undefined && match[3].trim().length > 0 ? match[3] : undefined;
    return {
        line,
        hash,
        ...(textHint !== undefined ? { textHint } : {}),
    };
}

function assertNoDisplayPrefixes(lines: string[]): void {
    for (const line of lines) {
        if (!line.length) continue;
        if (DISPLAY_PREFIX_RE.test(line) || DISPLAY_PREFIX_PLUS_RE.test(line)) {
            throw new Error(
                `[E_INVALID_PATCH] "lines" must contain literal file content, not rendered "LINE#HASH:" prefixes. Offending line: ${JSON.stringify(line)}`,
            );
        }
    }
}

function hashlineParseText(edit: string[] | undefined): string[] {
    // Strip a trailing \r; the file's own ending is applied later.
    const lines = (edit ?? []).map((line) => line.replace(/\r$/, ""));
    assertNoDisplayPrefixes(lines);
    return lines;
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function isTextReplaceKey(key: string): boolean {
    return key === "oldText" || key === "newText" || key === "old_text" || key === "new_text";
}

function assertEditItem(edit: Record<string, unknown>, index: number): void {
    if (!isRecord(edit)) {
        throw new Error(`Edit ${index} must be an object with "op", "lines", and anchor fields.`);
    }
    const unknownKeys = Object.keys(edit).filter((key) => !ITEM_KEYS.has(key));
    if (unknownKeys.length > 0) {
        if (unknownKeys.some(isTextReplaceKey)) {
            throw new Error(
                `Edit ${index} contains unsupported fields: ${unknownKeys.join(", ")}. Text-replace edits are not supported; use "replace", "append", or "prepend" with LINE#HASH anchors.`,
            );
        }
        throw new Error(`Edit ${index} contains unknown or unsupported fields: ${unknownKeys.join(", ")}.`);
    }

    if (typeof edit.op !== "string") {
        throw new Error(`Edit ${index} requires an "op" string.`);
    }
    if (edit.op !== "replace" && edit.op !== "append" && edit.op !== "prepend") {
        throw new Error(
            `[E_BAD_OP] Edit ${index} uses unknown op "${edit.op}". Expected "replace", "append", or "prepend".`,
        );
    }

    if ("pos" in edit && typeof edit.pos !== "string") {
        throw new Error(`Edit ${index} field "pos" must be a string when provided.`);
    }
    if ("end" in edit && typeof edit.end !== "string") {
        throw new Error(`Edit ${index} field "end" must be a string when provided.`);
    }
    if ("lines" in edit && !isStringArray(edit.lines)) {
        throw new Error(`Edit ${index} field "lines" must be a string array.`);
    }

    if (!("lines" in edit)) {
        throw new Error(`Edit ${index} requires a "lines" field.`);
    }

    if (edit.op === "replace" && typeof edit.pos !== "string") {
        throw new Error(`[E_BAD_OP] Edit ${index} with op "replace" requires a "pos" anchor string.`);
    }

    if ((edit.op === "append" || edit.op === "prepend") && "end" in edit) {
        throw new Error(
            `[E_BAD_OP] Edit ${index} with op "${edit.op}" does not support "end". Use "pos" or omit it for file boundary insertion.`,
        );
    }
}

/**
 * Validate + parse flat tool-schema edits into typed internal representations.
 *
 * Backstop validation + anchor parsing. Payloads arriving through pi's
 * agent loop were already validated against the published TypeBox schema
 * (additionalProperties, op enum, required fields, types), so most of
 * these checks are unreachable there; they exist for direct execute()
 * callers, where they keep garbage from crashing parseAnchorRef or
 * silently no-opping unsupported ops.
 *
 * Strict: provided anchors must parse successfully. Missing anchors are
 * fine for append (to EOF) and prepend (to BOF), but a malformed anchor
 * that was explicitly supplied is always an error.
 *
 * - replace + pos only: single-line replace
 * - replace + pos + end: range replace
 * - append + pos: append after that anchor
 * - prepend + pos: prepend before that anchor
 * - no anchors: file-level append/prepend (only for those ops)
 */

export function resolveEditAnchors(edits: HashlineToolEdit[]): HashlineEdit[] {
    const result: HashlineEdit[] = [];
    for (const [index, edit] of edits.entries()) {
        assertEditItem(edit as Record<string, unknown>, index);

        const op = edit.op;
        switch (op) {
            case "replace": {
                result.push({
                    op: "replace",
                    pos: parseAnchorRef(edit.pos!),
                    ...(edit.end ? { end: parseAnchorRef(edit.end) } : {}),
                    lines: hashlineParseText(edit.lines),
                });
                break;
            }
            case "append": {
                result.push({
                    op: "append",
                    ...(edit.pos ? { pos: parseAnchorRef(edit.pos) } : {}),
                    lines: hashlineParseText(edit.lines),
                });
                break;
            }
            case "prepend": {
                result.push({
                    op: "prepend",
                    ...(edit.pos ? { pos: parseAnchorRef(edit.pos) } : {}),
                    lines: hashlineParseText(edit.lines),
                });
                break;
            }
        }
    }
    return result;
}
