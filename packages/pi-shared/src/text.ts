/** The text parts of a tool result's content, in order; pi hands a string or an array of content parts. */
export function textParts(content: unknown): string[] {
    if (typeof content === "string") return [content];
    if (!Array.isArray(content)) return [];
    return content
        .map((part) => (part && typeof part === "object" ? (part as { type?: string; text?: string }) : {}))
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text!);
}

/** A tool result's text as one string; a failed call has nothing but this to render. */
export function resultText(result: { content: unknown }): string {
    return textParts(result.content).join("\n");
}
