// CSI: parameters, intermediates and a final byte. A string sequence (OSC, DCS, APC, PM, SOS) runs to BEL
// or ESC \, or to the end of its line. Any other escape: intermediates and a final byte.
const ESCAPE_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]P^_X][^\x07\x1b\n]*(?:\x07|\x1b\\)?|[ -/]*[0-~])/g;
// Control characters except tab and newline, carriage return included; U+FFF9-FFFB break width measurement.
const CONTROL_CHARACTER = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ufff9-\ufffb]/g;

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

/**
 * Makes captured command output safe to render: the terminal would execute its escape sequences and control
 * characters, so only text, tabs and newlines stay.
 */
export function sanitizeOutput(text: string): string {
    return text.replace(ESCAPE_SEQUENCE, "").replace(CONTROL_CHARACTER, "");
}
