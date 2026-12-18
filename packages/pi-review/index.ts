import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

type TuicrResult = { ok: true; text: string; stderr: string } | { ok: false; error: string };

const run = promisify(execFile);
// tuicr's own subcommands; a lone word that is not one of these is a git ref.
const SUBCOMMANDS = new Set(["pr", "mr", "tui", "review", "update"]);
const KEYWORDS: AutocompleteItem[] = [
    { value: "base", label: "base", description: "merge-base with the default branch + working tree" },
    { value: "pr ", label: "pr", description: "review a pull request" },
    { value: "-r ", label: "-r", description: "review a committed range only" },
    { value: "-p ", label: "-p", description: "limit the diff to a path" },
];

async function git(cwd: string, ...args: string[]): Promise<string> {
    try {
        return (await run("git", args, { cwd })).stdout.trim();
    } catch {
        return "";
    }
}

/** Splits like a shell: whitespace separates, quotes group, backslash escapes. */
export function parseArgs(text: string): string[] {
    const parts: string[] = [];
    let cur = "";
    let quote = "";
    let inToken = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote) quote = "";
            else if (ch === "\\" && quote === '"' && i + 1 < text.length) cur += text[++i];
            else cur += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            inToken = true;
        } else if (/\s/.test(ch)) {
            if (inToken) parts.push(cur);
            cur = "";
            inToken = false;
        } else {
            cur += ch === "\\" && i + 1 < text.length ? text[++i] : ch;
            inToken = true;
        }
    }
    if (inToken) parts.push(cur);
    return parts;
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

/** Maps /review arguments to tuicr arguments; anything it does not recognise passes through. */
export async function resolveArgs(cwd: string, text: string): Promise<string[]> {
    const parsed = parseArgs(text).filter((arg) => arg !== "--stdout");
    if (parsed.length === 0) return ["-w"];
    if (parsed.length > 1 || parsed[0].startsWith("-") || SUBCOMMANDS.has(parsed[0])) return parsed;
    const ref = parsed[0] === "base" ? await defaultBranch(cwd) : parsed[0];
    if (!ref) return ["-w"];
    return ["-r", ref.includes("..") ? ref : `${ref}...HEAD`, "-w"];
}

export async function completions(cwd: string, prefix: string): Promise<AutocompleteItem[] | null> {
    // Only the first word completes; later words belong to tuicr's own flags.
    if (/\s/.test(prefix.trimStart())) return null;
    const word = prefix.trimStart();
    const refs = (await git(cwd, "for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"))
        .split("\n")
        .filter((ref) => ref && !ref.endsWith("/HEAD"))
        .map((ref) => ({ value: ref, label: ref, description: `${ref}...HEAD + working tree` }));
    const items = [...KEYWORDS, ...refs].filter((item) => item.label.startsWith(word));
    return items.length ? items : null;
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

function followUp(slug: string): string {
    return [
        "",
        "---",
        `tuicr session: ${slug}`,
        "Handle each comment: some ask for a code change, others for an answer or explanation. " +
            "Delete a comment once it is fully handled so the next /review does not resend it, and keep the ones you are still working on or unsure about:",
        `- List IDs: tuicr review comments --session ${slug}`,
        `- Delete: tuicr review delete --session ${slug} --comment-id <id>`,
        'Deleting the last comment removes the session, so a "session not found" error after that is expected.',
    ].join("\n");
}

export default function (pi: ExtensionAPI) {
    pi.registerCommand("review", {
        description: "Review changes in tuicr and send the comments to pi (press y to export)",
        getArgumentCompletions: (prefix) => completions(process.cwd(), prefix),
        handler: async (args, ctx) => {
            if (ctx.mode !== "tui") {
                ctx.ui.notify("/review needs pi's interactive TUI", "error");
                return;
            }
            const tuicrArgs = await resolveArgs(ctx.cwd, args ?? "");
            const result = await ctx.ui.custom<TuicrResult>((tui, _theme, _keybindings, done) => {
                // Hand the terminal over only after this empty component has mounted.
                setTimeout(async () => {
                    tui.stop();
                    let value: TuicrResult;
                    try {
                        value = await runTuicr(ctx.cwd, tuicrArgs);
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
            await ctx.waitForIdle();
            pi.sendUserMessage(slug ? result.text + "\n" + followUp(slug) : result.text);
        },
    });
}
