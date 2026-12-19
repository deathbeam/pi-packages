import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, it } from "vitest";
import extension, { completions, parseArgs, resolveReview } from "../index.ts";

const dirs: string[] = [];

afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-review-"));
    dirs.push(dir);
    return dir;
}

function initRepo(dir: string, branch: string): string {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-b", branch);
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@example.com");
    writeFileSync(join(dir, "file.txt"), "initial\n");
    git(dir, "add", "file.txt");
    git(dir, "commit", "-m", "initial");
    return dir;
}

function tempRepo(branch: string): string {
    return initRepo(tempRoot(), branch);
}

function git(cwd: string, ...args: string[]): void {
    execFileSync("git", args, { cwd, stdio: "pipe" });
}

function callEntry(args: unknown): unknown {
    return {
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "call", name: "delegate", arguments: args }] },
    };
}

function loadExtension() {
    const commands = new Map<string, any>();
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const sent: string[] = [];
    extension({
        registerCommand: (name: string, options: any) => commands.set(name, options),
        on: (name: string, handler: (event: any, ctx: any) => any) => {
            const list = handlers.get(name) ?? [];
            list.push(handler);
            handlers.set(name, list);
        },
        sendUserMessage: (text: string) => sent.push(text),
    } as any);
    return {
        commands,
        handlers,
        sent,
        emit: async (name: string, event: any, ctx: any) => {
            for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
        },
    };
}

function commandContext(cwd: string) {
    const notifications: Array<{ message: string; level: string }> = [];
    let customCalls = 0;
    const ctx = {
        mode: "tui",
        cwd,
        ui: {
            notify: (message: string, level: string) => notifications.push({ message, level }),
            custom: (factory: any) => {
                customCalls++;
                return new Promise((resolve) => {
                    factory({ stop() {}, start() {}, requestRender() {} }, {}, {}, resolve);
                });
            },
        },
        waitForIdle: async () => {},
        sessionManager: { getBranch: () => [] },
    };
    return { ctx, notifications, customCalls: () => customCalls };
}

function fakeTuicr(root: string, slug?: string) {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const cwdFile = join(root, "tuicr-cwd.txt");
    const argsFile = join(root, "tuicr-args.txt");
    const script = join(bin, "tuicr");
    const sessionLine = slug ? `printf 'tuicr-session: ${slug}\\n' >&2\n` : "";
    writeFileSync(
        script,
        `#!/bin/sh\nprintf '%s' "$PWD" > '${cwdFile}'\nprintf '%s' "$*" > '${argsFile}'\nprintf 'Review comment\\n'\n${sessionLine}`,
    );
    chmodSync(script, 0o755);
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous ?? ""}`;
    return {
        cwd: () => readFileSync(cwdFile, "utf8"),
        args: () => readFileSync(argsFile, "utf8"),
        restore: () => {
            if (previous === undefined) delete process.env.PATH;
            else process.env.PATH = previous;
        },
    };
}

describe("parseArgs", () => {
    it("splits on whitespace and groups quotes", () => {
        assert.deepEqual(parseArgs("pr 123"), ["pr", "123"]);
        assert.deepEqual(parseArgs(`-p "src/my file.ts"`), ["-p", "src/my file.ts"]);
        assert.deepEqual(parseArgs(`-p 'src/my file.ts'`), ["-p", "src/my file.ts"]);
    });

    it("handles escapes", () => {
        assert.deepEqual(parseArgs(`"say \\"hi\\""`), ['say "hi"']);
        assert.deepEqual(parseArgs(`src/my\\ file.ts`), ["src/my file.ts"]);
        assert.deepEqual(parseArgs(`'a\\b'`), ["a\\b"]);
    });

    it("keeps empty quoted tokens", () => {
        assert.deepEqual(parseArgs(`"" ''`), ["", ""]);
        assert.deepEqual(parseArgs(`-p ""`), ["-p", ""]);
    });
});

describe("completions", () => {
    it("completes only base and pr by prefix", () => {
        assert.deepEqual(
            completions("ba")?.map((item) => item.label),
            ["base"],
        );
        assert.deepEqual(
            completions("p")?.map((item) => item.value),
            ["pr "],
        );
        assert.deepEqual(
            completions("")?.map((item) => item.value),
            ["base", "pr "],
        );

        assert.equal(completions("fe"), null);
        assert.equal(completions("-r"), null);
        assert.equal(completions("zzz"), null);
    });

    it("returns null after the first word", () => {
        assert.equal(completions("pr "), null);
        assert.equal(completions("base extra"), null);
    });

    it("offers recent session directories and filters by name or path", async () => {
        const base = join(tempRoot(), "work");
        const branch = [
            callEntry({ cwd: "../old" }),
            callEntry({ cwd: "../new" }),
            callEntry({ cwd: "../my repo" }),
            callEntry({ cwd: "null" }),
            callEntry({}),
            callEntry({ cwd: null }),
            callEntry({ cwd: "." }),
            callEntry({ cwd: "~/docs" }),
            callEntry({ cwd: "../new" }),
        ];
        const app = loadExtension();
        const ctx = { cwd: base, sessionManager: { getBranch: () => branch } };
        await app.emit("session_start", {}, ctx);
        const complete = app.commands.get("review").getArgumentCompletions;

        assert.deepEqual(
            complete("")?.map((item: any) => item.value),
            ["../new ", "~/docs ", '"../my repo" ', "../old ", "base", "pr "],
        );
        assert.deepEqual(
            complete("")?.map((item: any) => item.label),
            ["new", "docs", "my repo", "old", "base", "pr"],
        );
        assert.deepEqual(
            complete("ne")?.map((item: any) => item.value),
            ["../new "],
        );
        assert.deepEqual(
            complete("do")?.map((item: any) => item.value),
            ["~/docs "],
        );
        assert.deepEqual(
            complete("../o")?.map((item: any) => item.value),
            ["../old "],
        );
        assert.deepEqual(
            complete("ba")?.map((item: any) => item.value),
            ["base"],
        );
        assert.deepEqual(
            complete("pr")?.map((item: any) => item.value),
            ["pr "],
        );
        assert.deepEqual(
            complete("../new ")?.map((item: any) => item.value),
            ["../new base", "../new pr "],
        );
        assert.deepEqual(
            complete("../new p")?.map((item: any) => item.value),
            ["../new pr "],
        );
        assert.deepEqual(
            complete('"../my repo" ')?.map((item: any) => item.value),
            ['"../my repo" base', '"../my repo" pr '],
        );
        assert.equal(complete("origin/main "), null);
    });

    it("reads active branch history on completion", async () => {
        const base = join(tempRoot(), "work");
        let branch = [callEntry({ cwd: "../one" })];
        const app = loadExtension();
        const ctx = { cwd: base, sessionManager: { getBranch: () => branch } };
        await app.emit("session_start", {}, ctx);
        const complete = app.commands.get("review").getArgumentCompletions;
        assert.deepEqual(
            complete("")?.map((item: any) => item.value),
            ["../one ", "base", "pr "],
        );

        branch = [...branch, callEntry({ cwd: "../two" })];
        assert.deepEqual(
            complete("")?.map((item: any) => item.value),
            ["../two ", "../one ", "base", "pr "],
        );
    });
});
describe("resolveReview", () => {
    it("keeps default args, refs, ranges, and --stdout filtering", async () => {
        assert.deepEqual((await resolveReview(process.cwd(), "")).args, ["-w"]);
        assert.deepEqual((await resolveReview(process.cwd(), "   ")).args, ["-w"]);
        assert.deepEqual((await resolveReview(process.cwd(), "master")).args, ["-r", "master...HEAD", "-w"]);
        assert.deepEqual((await resolveReview(process.cwd(), "A..B")).args, ["-r", "A..B", "-w"]);
        assert.deepEqual((await resolveReview(process.cwd(), "--stdout")).args, ["-w"]);
        assert.deepEqual((await resolveReview(process.cwd(), "master --stdout")).args, ["-r", "master...HEAD", "-w"]);
        assert.deepEqual((await resolveReview(process.cwd(), "--stdout -r X")).args, ["-r", "X"]);
        assert.deepEqual((await resolveReview(process.cwd(), "pr 123")).args, ["pr", "123"]);
        assert.deepEqual((await resolveReview(process.cwd(), "-r X")).args, ["-r", "X"]);
    });

    it("uses an explicit directory for git resolution, refs, and args", async () => {
        const root = tempRoot();
        const base = join(root, "base");
        const other = join(root, "my repo");
        initRepo(base, "topic");
        initRepo(other, "main");

        const byDir = await resolveReview(base, `"../my repo" base`);
        assert.equal(byDir.cwd, resolve(other));
        assert.deepEqual(byDir.args, ["-r", "main...HEAD", "-w"]);

        assert.deepEqual((await resolveReview(base, `"../my repo"`)).args, ["-w"]);
        assert.deepEqual((await resolveReview(base, `"../my repo" origin/main`)).args, [
            "-r",
            "origin/main...HEAD",
            "-w",
        ]);
        assert.deepEqual((await resolveReview(base, `"../my repo" pr 12`)).args, ["pr", "12"]);
        assert.deepEqual((await resolveReview(base, `"../my repo" -p src`)).args, ["-p", "src"]);

        const plain = await resolveReview(base, "origin/main");
        assert.equal(plain.cwd, base);
        assert.deepEqual(plain.args, ["-r", "origin/main...HEAD", "-w"]);
    });

    it("keeps bare names as keywords or refs and selects directories only by explicit path", async () => {
        const base = tempRepo("main");
        const nested = join(base, "base");
        initRepo(nested, "master");

        const bare = await resolveReview(base, "base");
        assert.equal(bare.cwd, base);
        assert.deepEqual(bare.args, ["-r", "main...HEAD", "-w"]);

        const explicit = await resolveReview(base, "./base base");
        assert.equal(explicit.cwd, resolve(nested));
        assert.deepEqual(explicit.args, ["-r", "master...HEAD", "-w"]);
        assert.deepEqual((await resolveReview(base, "./base")).args, ["-w"]);

        const ref = await resolveReview(base, "web");
        assert.equal(ref.cwd, base);
        assert.deepEqual(ref.args, ["-r", "web...HEAD", "-w"]);

        const withoutMain = tempRepo("topic");
        assert.deepEqual((await resolveReview(withoutMain, "base")).args, ["-w"]);
    });

    it("rejects invalid explicit directories", async () => {
        const base = tempRepo("main");
        writeFileSync(join(base, "note.txt"), "x\n");
        await assert.rejects(() => resolveReview(base, "../no-such-review-dir"), /does not exist/);
        await assert.rejects(() => resolveReview(base, "./note.txt"), /not a directory/);
    });
});

describe("review command handler", () => {
    it("runs tuicr and points exported comments at an explicit directory", async () => {
        const root = tempRoot();
        const base = join(root, "base");
        const other = join(root, "my repo");
        initRepo(base, "topic");
        initRepo(other, "main");
        const fake = fakeTuicr(root, "sess-1");
        try {
            const app = loadExtension();
            const out = commandContext(base);
            await app.commands.get("review").handler(`"../my repo" base`, out.ctx);

            assert.equal(fake.cwd(), resolve(other));
            assert.equal(fake.args(), "--stdout -r main...HEAD -w");
            assert.equal(out.notifications.length, 0);
            assert.equal(app.sent.length, 1);
            assert.ok(app.sent[0].includes(`Review directory: ${resolve(other)}`));
            assert.match(app.sent[0], /cd '.*my repo' && tuicr review comments --session sess-1/);
            assert.match(app.sent[0], /cd '.*my repo' && tuicr review delete --session sess-1/);
        } finally {
            fake.restore();
        }
    });

    it("uses tuicr directory without a prefix for a same-directory slug", async () => {
        const root = tempRoot();
        const base = join(root, "base");
        initRepo(base, "main");
        const fake = fakeTuicr(root, "sess-same");
        try {
            const app = loadExtension();
            const out = commandContext(base);
            await app.commands.get("review").handler("", out.ctx);

            assert.equal(fake.cwd(), resolve(base));
            assert.equal(fake.args(), "--stdout -w");
            assert.equal(app.sent.length, 1);
            assert.match(app.sent[0], /tuicr session: sess-same/);
            assert.match(app.sent[0], /- List IDs: tuicr review comments --session sess-same/);
            assert.match(app.sent[0], /- Delete: tuicr review delete --session sess-same/);
            assert.doesNotMatch(app.sent[0], /Review directory:/);
            assert.doesNotMatch(app.sent[0], /\bcd /);
        } finally {
            fake.restore();
        }
    });

    it("keeps the directory context when tuicr exports no session slug", async () => {
        const root = tempRoot();
        const base = join(root, "base");
        const other = join(root, "my repo");
        initRepo(base, "main");
        initRepo(other, "main");
        const fake = fakeTuicr(root);
        try {
            const app = loadExtension();
            const out = commandContext(base);
            await app.commands.get("review").handler(`"../my repo"`, out.ctx);

            assert.equal(fake.cwd(), resolve(other));
            assert.equal(fake.args(), "--stdout -w");
            assert.equal(app.sent.length, 1);
            assert.ok(app.sent[0].includes(`Review directory: ${resolve(other)}`));
            assert.doesNotMatch(app.sent[0], /tuicr session:/);
        } finally {
            fake.restore();
        }
    });

    it("reports an invalid explicit directory without running tuicr", async () => {
        const base = tempRepo("main");
        const app = loadExtension();
        const out = commandContext(base);
        await app.commands.get("review").handler("../missing-review-dir", out.ctx);

        assert.equal(out.customCalls(), 0);
        assert.equal(app.sent.length, 0);
        assert.equal(out.notifications.length, 1);
        assert.equal(out.notifications[0].level, "error");
        assert.match(out.notifications[0].message, /does not exist/);
    });
});

describe("extension", () => {
    it("registers the review command", () => {
        const app = loadExtension();
        const command = app.commands.get("review");
        assert.ok(command);
        assert.equal(typeof command.handler, "function");
        assert.equal(typeof command.getArgumentCompletions, "function");
    });
});
