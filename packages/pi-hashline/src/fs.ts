import { randomUUID } from "crypto";
import { detectSupportedImageMimeTypeFromFile } from "@earendil-works/pi-coding-agent";
import { lstat, mkdir, open, readFile, readlink, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, parse, resolve, sep } from "path";

type LoadedFile =
    | { kind: "directory" }
    | { kind: "image" }
    | { kind: "text"; text: string; hadUtf8DecodeErrors?: true }
    | { kind: "binary"; description: string };

/**
 * Classify a path and load its content.
 *
 * - Images use pi's own detection (jpeg/png/gif/webp/bmp); callers hand image
 *   reads to pi's built-in read tool.
 * - A null byte marks a file binary. pi's read tool makes no such check and
 *   would return mojibake; this extension needs text to anchor.
 * - Everything else is decoded as UTF-8, invalid bytes becoming U+FFFD. The
 *   flag records lossy decoding so callers can warn.
 */
export async function loadFileKindAndText(filePath: string): Promise<LoadedFile> {
    const pathStat = await stat(filePath);
    if (pathStat.isDirectory()) {
        return { kind: "directory" };
    }
    if (!pathStat.isFile()) {
        return { kind: "binary", description: "unsupported file type" };
    }

    if (await detectSupportedImageMimeTypeFromFile(filePath)) {
        return { kind: "image" };
    }

    const buffer = await readFile(filePath);
    if (buffer.includes(0)) {
        return { kind: "binary", description: "null bytes detected" };
    }

    let hadUtf8DecodeErrors = false;
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
        hadUtf8DecodeErrors = true;
    }

    return {
        kind: "text",
        text: buffer.toString("utf-8"),
        ...(hadUtf8DecodeErrors ? { hadUtf8DecodeErrors: true as const } : {}),
    };
}

export async function resolveMutationTargetPath(path: string): Promise<string> {
    const absolutePath = resolve(path);
    const { root } = parse(absolutePath);
    const parts = absolutePath
        .slice(root.length)
        .split(sep)
        .filter((part) => part.length > 0);
    const visitedSymlinks = new Set<string>();

    async function resolveFromParts(currentPath: string, remainingParts: string[]): Promise<string> {
        if (remainingParts.length === 0) {
            return currentPath;
        }

        const [nextPart, ...tail] = remainingParts;
        const candidatePath = join(currentPath, nextPart);

        try {
            const candidateStats = await lstat(candidatePath);
            if (!candidateStats.isSymbolicLink()) {
                return resolveFromParts(candidatePath, tail);
            }

            if (visitedSymlinks.has(candidatePath)) {
                const error = new Error(`Too many symbolic links while resolving ${path}`) as NodeJS.ErrnoException;
                error.code = "ELOOP";
                throw error;
            }
            visitedSymlinks.add(candidatePath);

            const linkTargetPath = resolve(dirname(candidatePath), await readlink(candidatePath));
            const targetParts = linkTargetPath
                .slice(parse(linkTargetPath).root.length)
                .split(sep)
                .filter((part) => part.length > 0);
            return resolveFromParts(parse(linkTargetPath).root, [...targetParts, ...tail]);
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
                return join(candidatePath, ...tail);
            }
            throw error;
        }
    }

    return resolveFromParts(root, parts);
}

async function assertExpectedContent(path: string, expectedContent: string | undefined): Promise<void> {
    if (expectedContent === undefined) return;
    let currentContent: string | null;
    try {
        currentContent = await readFile(path, "utf-8");
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        currentContent = null;
    }
    if (currentContent !== expectedContent) {
        throw new Error(
            `[E_FILE_CHANGED] File changed after it was read. Re-read before retrying; no changes were written.`,
        );
    }
}

export async function writeFileAtomically(
    path: string,
    content: string,
    options?: { alreadyResolved?: true; expectedContent?: string },
): Promise<void> {
    const targetPath = options?.alreadyResolved ? path : await resolveMutationTargetPath(path);
    let existingStats: Awaited<ReturnType<typeof stat>> | null = null;
    try {
        existingStats = await stat(targetPath);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw error;
        }
    }
    if (existingStats && existingStats.nlink > 1) {
        // Hard-linked files cannot be atomically replaced without breaking inode
        // sharing, so preserve links by updating existing inode in place.
        await assertExpectedContent(targetPath, options?.expectedContent);
        await writeFile(targetPath, content, "utf-8");
        return;
    }
    const dir = dirname(targetPath);
    const tempPath = join(dir, `.tmp-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const tempHandle = await open(tempPath, "wx", 0o600);
    try {
        await tempHandle.writeFile(content, "utf-8");
        if (existingStats) {
            await tempHandle.chmod(existingStats.mode & 0o7777);
        }
        await tempHandle.close();
        await assertExpectedContent(targetPath, options?.expectedContent);
        await rename(tempPath, targetPath);
    } catch (error: unknown) {
        await tempHandle.close().catch(() => undefined);
        await unlink(tempPath).catch(() => undefined);
        throw error;
    }
}

export function detectLineEnding(content: string): "\r\n" | "\n" {
    const crlfIdx = content.indexOf("\r\n");
    const lfIdx = content.indexOf("\n");
    if (lfIdx === -1 || crlfIdx === -1) return "\n";
    return crlfIdx < lfIdx ? "\r\n" : "\n";
}

export function normalizeToLF(text: string): string {
    return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function restoreLineEndings(text: string, ending: "\r\n" | "\n"): string {
    return ending === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}

// Returns true when normalizeToLF + restoreLineEndings will not round-trip the
// file's endings: mixed styles (CRLF plus bare LF, or lone CR mixed with
// anything), or a pure classic-Mac CR file (detectLineEnding has no CR branch,
// so an edit rewrites it as LF). A file uniform in LF or CRLF returns false.
export function hasMixedLineEndings(content: string): boolean {
    const hasCrlf = /\r\n/.test(content);
    // Bare LF: a \n not immediately preceded by \r
    const hasBareLf = /(?<!\r)\n/.test(content);
    // Lone CR: a \r not followed by \n
    const hasLoneCr = /\r(?!\n)/.test(content);

    const styleCount = [hasCrlf, hasBareLf, hasLoneCr].filter(Boolean).length;
    return styleCount > 1 || hasLoneCr;
}

export function stripBom(content: string): { bom: string; text: string } {
    return content.startsWith("\uFEFF") ? { bom: "\uFEFF", text: content.slice(1) } : { bom: "", text: content };
}
