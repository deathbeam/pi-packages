/** A model's arg as text: trimmed, and "" for the literal "null" a strict model sends for an omitted optional. */
export function argText(value: unknown): string {
    const text = typeof value === "string" ? value.trim() : "";
    return text === "null" ? "" : text;
}

/** Absent, null and the literal "null" strict models send all mean "not set". */
export function callArg(value: unknown): string | undefined {
    if (typeof value === "number") return String(value);
    return typeof value === "string" && value !== "" && value !== "null" ? value : undefined;
}

/**
 * Drops the optionals a strict model sent as null, "null" or ["null"], in place: pi rejects those for numbers, passes
 * them through for strings, and coerces a bare "null" for an array param into ["null"] before execute runs.
 */
export function dropNullOptionals<T extends object>(params: T, keys: readonly string[]): T {
    const target = params as Record<string, unknown>;
    for (const key of keys) {
        const value = target[key];
        if (value === null || value === "null" || (Array.isArray(value) && value.length === 1 && value[0] === "null"))
            delete target[key];
    }
    return params;
}
