import { readFileSync } from "node:fs";

export function loadPrompt(url: URL): string {
    return readFileSync(url, "utf8");
}

export function loadPromptGuidelines(url: URL): string[] {
    return loadPrompt(url)
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("- "))
        .map((line) => line.slice(2));
}

export function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error("Operation aborted");
}
