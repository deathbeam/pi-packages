import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, it } from "vitest";
import extension, { completions, parseArgs, resolveArgs } from "../index.ts";

const dirs: string[] = [];

afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempRepo(branch: string): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-review-"));
    dirs.push(dir);
    git(dir, "init", "-b", branch);
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@example.com");
    writeFileSync(join(dir, "file.txt"), "initial\n");
    git(dir, "add", "file.txt");
    git(dir, "commit", "-m", "initial");
    return dir;
}

function git(cwd: string, ...args: string[]): void {
    execFileSync("git", args, { cwd, stdio: "pipe" });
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

describe("resolveArgs", () => {
    it("defaults to the working tree", async () => {
        assert.deepEqual(await resolveArgs(process.cwd(), ""), ["-w"]);
        assert.deepEqual(await resolveArgs(process.cwd(), "   "), ["-w"]);
    });

    it("turns a ref into a range plus working tree", async () => {
        assert.deepEqual(await resolveArgs(process.cwd(), "master"), ["-r", "master...HEAD", "-w"]);
        assert.deepEqual(await resolveArgs(process.cwd(), "A..B"), ["-r", "A..B", "-w"]);
    });

    it("drops --stdout", async () => {
        assert.deepEqual(await resolveArgs(process.cwd(), "--stdout"), ["-w"]);
        assert.deepEqual(await resolveArgs(process.cwd(), "master --stdout"), ["-r", "master...HEAD", "-w"]);
        assert.deepEqual(await resolveArgs(process.cwd(), "--stdout -r X"), ["-r", "X"]);
    });

    it("passes raw flags and subcommands through", async () => {
        assert.deepEqual(await resolveArgs(process.cwd(), "pr 123"), ["pr", "123"]);
        assert.deepEqual(await resolveArgs(process.cwd(), "-r X"), ["-r", "X"]);
    });

    it("resolves base against the default branch", async () => {
        const withMain = tempRepo("main");
        assert.deepEqual(await resolveArgs(withMain, "base"), ["-r", "main...HEAD", "-w"]);

        const withoutMain = tempRepo("topic");
        assert.deepEqual(await resolveArgs(withoutMain, "base"), ["-w"]);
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
});

describe("extension", () => {
    it("registers the review command", () => {
        let name = "";
        let command: { handler?: unknown; getArgumentCompletions?: unknown } = {};
        extension({
            registerCommand: (registeredName: string, options: typeof command) => {
                name = registeredName;
                command = options;
            },
        } as any);
        assert.equal(name, "review");
        assert.equal(typeof command.handler, "function");
        assert.equal(typeof command.getArgumentCompletions, "function");
    });
});
