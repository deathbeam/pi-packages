import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
let images: unknown = {};

/** Temp dir that cleanupTempDirs() removes. */
export function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
}

export function cleanupTempDirs(): void {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

/** The `images` settings the stubbed pi.getSettings() returns, as pi merged them from global and project. */
export function setImages(next: unknown): void {
    images = next;
}

export function getSettings(): { images: unknown } {
    return { images };
}
