import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionManager } from "@earendil-works/pi-coding-agent";

/** A model-supplied path against `cwd`: unicode spaces normalise, one leading `@` drops, `file://` and `~` resolve. */
export function resolveToCwd(filePath: string, cwd: string): string {
    const normalized = filePath.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
    let path = normalized;
    if (normalized.startsWith("file://")) {
        try {
            path = fileURLToPath(normalized);
        } catch {
            // Not a valid file URL: treat it as a plain path.
        }
    }
    const expanded = path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
    return resolve(cwd, expanded);
}

/**
 * The scan root for a session manager's transcripts: under pi's default layout the session dir is one project's
 * encoded-cwd dir nested under the sessions root, so the root is its parent; a custom session dir holds the files
 * itself.
 */
export function sessionRoot(sessionManager: { getSessionDir(): string }): string {
    const dir = sessionManager.getSessionDir();
    // shortcut: cast, ReadonlySessionManager lacks usesDefaultSessionDir, drop it once pi adds the method
    const sm = sessionManager as SessionManager;
    // pi --no-session reports "", and dirname("") is the cwd, so an absent dir must scan nothing.
    return dir && sm.usesDefaultSessionDir() ? dirname(dir) : dir;
}
