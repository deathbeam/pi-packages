import { createReadStream } from "node:fs";

const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
const DEFAULT_HIGH_WATER_MARK = 64 * 1024;

function stripCR(line: string): string {
    return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/**
 * LF-only JSONL lines: readline also splits literal U+2028/U+2029 inside JSON strings, so split on `\n` only and
 * strip a trailing `\r`. A final line without a newline is yielded when non-empty; a line over `maxLineBytes` is
 * skipped and reported through `onOversized`. Read errors reject the iteration; breaking out closes the stream.
 */
export async function* jsonlLines(
    file: string,
    options: { maxLineBytes?: number; highWaterMark?: number; onOversized?: () => void } = {},
): AsyncGenerator<string> {
    const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    const stream = createReadStream(file, {
        encoding: "utf8",
        highWaterMark: options.highWaterMark ?? DEFAULT_HIGH_WATER_MARK,
    });
    let pending = "";
    let pendingBytes = 0;
    let skipping = false;
    try {
        for await (const chunk of stream) {
            const text = chunk as string;
            let start = 0;
            for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
                const segment = text.slice(start, newline);
                start = newline + 1;
                if (skipping) skipping = false;
                else if (pendingBytes + Buffer.byteLength(segment) > maxLineBytes) options.onOversized?.();
                else yield stripCR(pending + segment);
                pending = "";
                pendingBytes = 0;
            }
            if (!skipping) {
                const tail = text.slice(start);
                pending += tail;
                pendingBytes += Buffer.byteLength(tail);
                if (pendingBytes > maxLineBytes) {
                    options.onOversized?.();
                    pending = "";
                    pendingBytes = 0;
                    skipping = true;
                }
            }
        }
        if (!skipping && pending) yield stripCR(pending);
    } finally {
        stream.destroy();
    }
}
