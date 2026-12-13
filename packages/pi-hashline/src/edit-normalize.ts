import { dropNullOptionals } from "@deathbeam/pi-shared";

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse JSON-string edits and drop string "null" pos/end: pi drops actual
 * null but passes "null" through for string optionals. Then reject null
 * "lines" payloads: Value.Convert turns null into ["null"], which passes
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
    if (Array.isArray(parsed)) {
        for (const [index, edit] of parsed.entries()) {
            if (!isRecord(edit)) continue;
            dropNullOptionals(edit, ["pos", "end"]);
            if (edit.lines === null) {
                throw new Error(
                    `Edit ${index}: "lines" is null. "lines" is required content; provide an array of lines.`,
                );
            }
        }
    }
    return parsed;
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
