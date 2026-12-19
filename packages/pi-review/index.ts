import { execFile, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

type TuicrResult = { ok: true; text: string; stderr: string } | { ok: false; error: string };
type ReviewTarget = { cwd: string; tokens: string[] };

const run = promisify(execFile);
// tuicr's own subcommands; a lone word that is not one of these is a git ref.
const SUBCOMMANDS = new Set(["pr", "mr", "tui", "review", "update"]);
const KEYWORDS: AutocompleteItem[] = [
    { value: "base", label: "base", description: "merge-base with the default branch + working tree" },
    { value: "pr ", label: "pr", description: "review a pull request" },
];

async function git(cwd: string, ...args: string[]): Promise<string> {
    try {
        return (await run("git", args, { cwd })).stdout.trim();
    } catch {
        return "";
    }
}

function tokenizeArgs(text: string) {
    const tokens: string[] = [];
    let current = "";
    let quote = "";
    let inToken = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote) quote = "";
            else if (ch === "\\" && quote === '"' && i + 1 < text.length) current += text[++i];
            else current += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            inToken = true;
        } else if (/\s/.test(ch)) {
            if (inToken) {
                tokens.push(current);
                current = "";
                inToken = false;
            }
        } else {
            current += ch === "\\" && i + 1 < text.length ? text[++i] : ch;
            inToken = true;
        }
    }
    return { tokens, current, inToken };
}

/** Splits like a shell: whitespace separates, quotes group, backslash escapes. */
export function parseArgs(text: string): string[] {
    const { tokens, current, inToken } = tokenizeArgs(text);
    return inToken ? [...tokens, current] : tokens;
}

async function defaultBranch(cwd: string): Promise<string> {
    const candidates: string[] = [];
    for (const remote of ["origin", "upstream"]) {
        const head = await git(cwd, "symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`);
        if (head) candidates.push(head);
    }
    candidates.push("origin/master", "origin/main", "master", "main");
    for (const ref of candidates) {
        if (await git(cwd, "merge-base", "HEAD", ref)) return ref;
    }
    return "";
}

function expandPath(cwd: string, value: string): string {
    const expanded =
        value === "~"
            ? homedir()
            : value.startsWith("~/") || value.startsWith("~\\")
              ? join(homedir(), value.slice(2))
              : value;
    return resolve(cwd, expanded);
}

function isPathArg(arg: string): boolean {
    return arg === "." || arg === ".." || arg === "~" || /^(?:\.{1,2}|~)[\\/]/.test(arg) || isAbsolute(arg);
}

function quoteArg(value: string): string {
    return /[\s"'\\]/.test(value) ? `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : value;
}

function shellQuote(value: string): string {
    return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/** Relative to the session cwd, or shortened with ~ when that is shorter. */
function compactPath(target: string, base: string): string {
    const rel = relative(base, target);
    const home = homedir();
    const tilde = target === home ? "~" : target.startsWith(`${home}${sep}`) ? `~${sep}${relative(home, target)}` : "";
    return tilde && (!rel || tilde.length < rel.length) ? tilde : rel;
}

function insertionPath(target: string, base: string): string {
    const path = compactPath(target, base);
    return isPathArg(path) ? path : `./${path}`;
}

/** Other working directories from active-branch tool calls, most recent first. */
function sessionDirectories(branch: readonly SessionEntry[], cwd: string): string[] {
    const base = resolve(cwd);
    const seen = new Set<string>();
    const dirs: string[] = [];
    for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry.type !== "message" || entry.message.role !== "assistant") continue;
        for (let j = entry.message.content.length - 1; j >= 0; j--) {
            const block = entry.message.content[j];
            if (block.type !== "toolCall") continue;
            const raw = block.arguments.cwd;
            if (typeof raw !== "string") continue;
            const value = raw.trim();
            if (!value || value === "null") continue;
            const dir = expandPath(base, value);
            if (dir === base || seen.has(dir)) continue;
            seen.add(dir);
            dirs.push(dir);
        }
    }
    return dirs;
}

export function completions(
    prefix: string,
    cwd = process.cwd(),
    dirs: readonly string[] = [],
): AutocompleteItem[] | null {
    const { tokens: completed, current } = tokenizeArgs(prefix);
    if (completed.length === 0) {
        const query = current.toLowerCase();
        const items: AutocompleteItem[] = [];
        for (const dir of dirs) {
            const path = insertionPath(dir, resolve(cwd));
            const label = basename(dir) || dir;
            if (query && !label.toLowerCase().includes(query) && !path.toLowerCase().includes(query)) continue;
            items.push({ value: `${quoteArg(path)} `, label, description: path });
        }
        items.push(...KEYWORDS.filter((item) => item.label.startsWith(current)));
        return items.length ? items : null;
    }
    if (completed.length > 1 || !isPathArg(completed[0])) return null;
    const dir = quoteArg(completed[0]);
    const items = KEYWORDS.filter((item) => item.label.startsWith(current)).map((item) => ({
        ...item,
        value: `${dir} ${item.value}`,
    }));
    return items.length ? items : null;
}

function resolveTarget(cwd: string, text: string): ReviewTarget {
    const tokens = parseArgs(text);
    if (!tokens.length || !isPathArg(tokens[0])) return { cwd, tokens };
    const target = expandPath(cwd, tokens[0]);
    let stat;
    try {
        stat = statSync(target);
    } catch {
        throw new Error(`Review directory "${tokens[0]}" does not exist.`);
    }
    if (!stat.isDirectory()) throw new Error(`Review directory "${tokens[0]}" is not a directory.`);
    return { cwd: target, tokens: tokens.slice(1) };
}

async function resolveTokens(cwd: string, tokens: readonly string[]): Promise<string[]> {
    const parsed = tokens.filter((arg) => arg !== "--stdout");
    if (parsed.length === 0) return ["-w"];
    if (parsed.length > 1 || parsed[0].startsWith("-") || SUBCOMMANDS.has(parsed[0])) return parsed;
    const ref = parsed[0] === "base" ? await defaultBranch(cwd) : parsed[0];
    if (!ref) return ["-w"];
    return ["-r", ref.includes("..") ? ref : `${ref}...HEAD`, "-w"];
}

/** Resolves an optional explicit leading directory and the tuicr arguments for it. */
export async function resolveReview(cwd: string, text: string): Promise<{ cwd: string; args: string[] }> {
    const target = resolveTarget(cwd, text);
    return { cwd: target.cwd, args: await resolveTokens(target.cwd, target.tokens) };
}

function runTuicr(cwd: string, args: string[]): Promise<TuicrResult> {
    return new Promise((resolve) => {
        // Under --stdout tuicr draws on /dev/tty, so stdout carries only the exported markdown.
        const child = spawn("tuicr", ["--stdout", ...args], { cwd, stdio: ["inherit", "pipe", "pipe"] });
        let text = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => (text += chunk));
        child.stderr.setEncoding("utf8").on("data", (chunk) => {
            stderr += chunk;
            process.stderr.write(chunk);
        });
        child.on("error", (error) => resolve({ ok: false, error: `tuicr: ${error.message}` }));
        child.on("close", (code) =>
            resolve(
                code === 0
                    ? { ok: true, text: text.trim(), stderr }
                    : { ok: false, error: `tuicr exited with code ${code}` },
            ),
        );
    });
}

function followUp(slug: string | undefined, reviewCwd: string, baseCwd: string): string {
    const elsewhere = resolve(reviewCwd) !== resolve(baseCwd);
    const prefix = elsewhere ? `cd ${shellQuote(reviewCwd)} && ` : "";
    const lines = [""];
    if (elsewhere) {
        lines.push(
            "---",
            `Review directory: ${reviewCwd}`,
            "Relative files and tuicr session commands belong to this directory.",
        );
    }
    if (slug) {
        if (!elsewhere) lines.push("---");
        lines.push(
            `tuicr session: ${slug}`,
            "Handle each comment: change the code, answer the question, or explain. " +
                "Delete each comment once fully handled so the next /review skips it; keep any still in progress or uncertain:",
            `- List IDs: ${prefix}tuicr review comments --session ${slug}`,
            `- Delete: ${prefix}tuicr review delete --session ${slug} --comment-id <id>`,
            'Deleting the last comment removes the session; a "session not found" error after that is expected.',
        );
    }
    return lines.length > 1 ? lines.join("\n") : "";
}

export default function (pi: ExtensionAPI) {
    let baseCwd = process.cwd();
    let sessionManager: ExtensionContext["sessionManager"] | undefined;
    pi.on("session_start", (_event, ctx) => {
        baseCwd = ctx.cwd;
        sessionManager = ctx.sessionManager;
    });

    pi.registerCommand("review", {
        description: "Review changes in tuicr and send the comments to pi (press y to export)",
        getArgumentCompletions: (prefix) => {
            const dirs = sessionManager ? sessionDirectories(sessionManager.getBranch(), baseCwd) : [];
            return completions(prefix, baseCwd, dirs);
        },
        handler: async (args, ctx) => {
            if (ctx.mode !== "tui") {
                ctx.ui.notify("/review needs pi's interactive TUI", "error");
                return;
            }
            let review: { cwd: string; args: string[] };
            try {
                review = await resolveReview(ctx.cwd, args ?? "");
            } catch (error) {
                ctx.ui.notify((error as Error).message, "error");
                return;
            }
            const result = await ctx.ui.custom<TuicrResult>((tui, _theme, _keybindings, done) => {
                // Hand the terminal over only after this empty component has mounted.
                setTimeout(async () => {
                    tui.stop();
                    let value: TuicrResult;
                    try {
                        value = await runTuicr(review.cwd, review.args);
                    } catch (error) {
                        value = { ok: false, error: `tuicr: ${(error as Error).message}` };
                    } finally {
                        tui.start();
                        tui.requestRender(true);
                    }
                    done(value);
                }, 0);
                return { render: () => [], invalidate: () => {} };
            });

            if (!result.ok) return ctx.ui.notify(result.error, "error");
            if (!result.text) return ctx.ui.notify("No review comments to send.", "info");
            const slug = /^tuicr-session:\s*(.+)$/m.exec(result.stderr)?.[1].trim();
            const extra = followUp(slug, review.cwd, ctx.cwd);
            await ctx.waitForIdle();
            pi.sendUserMessage(extra ? result.text + "\n" + extra : result.text);
        },
    });
}
