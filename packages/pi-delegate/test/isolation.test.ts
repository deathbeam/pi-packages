import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, it, vi } from "vitest";
import { applyClone, cloneStat, createIsolation, removeClone } from "../src/isolation.ts";
import { cleanup, tempGitRepo } from "./helpers.ts";

// The suite relocates HOME (helpers.ts), which hides git lfs install's global filter config, so this supplies it;
// with `required` a failing filter is fatal, as it is in a real LFS checkout.
const lfsFilter = {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "filter.lfs.process",
    GIT_CONFIG_VALUE_0: "git-lfs filter-process",
    GIT_CONFIG_KEY_1: "filter.lfs.required",
    GIT_CONFIG_VALUE_1: "true",
};
const hasLfs = spawnSync("git", ["lfs", "version"]).status === 0;

afterAll(cleanup);

describe("createIsolation", () => {
    // Isolation snapshots the main tree as the user sees it: uncommitted and untracked work, but never .pi/worktrees.
    it("snapshots uncommitted work without the worktree clones", async () => {
        const repo = tempGitRepo({ "tracked.txt": "one\n" });
        try {
            writeFileSync(join(repo.dir, "tracked.txt"), "two\n");
            writeFileSync(join(repo.dir, "untracked.txt"), "new\n");
            mkdirSync(join(repo.dir, ".pi", "worktrees", "junk"), { recursive: true });
            writeFileSync(join(repo.dir, ".pi", "worktrees", "junk", "secret.txt"), "no\n");
            const iso = await createIsolation(repo.dir, "snap1");
            try {
                assert.equal(readFileSync(join(iso.clone, "tracked.txt"), "utf8"), "two\n", "uncommitted edit missing");
                assert.equal(readFileSync(join(iso.clone, "untracked.txt"), "utf8"), "new\n", "untracked file missing");
                assert.equal(
                    existsSync(join(iso.clone, ".pi", "worktrees", "junk", "secret.txt")),
                    false,
                    ".pi/worktrees leaked into the snapshot",
                );
                // The report stages through a scratch index, so it must not touch the clone's own index.
                writeFileSync(join(iso.clone, "later.txt"), "x\n");
                assert.match((await cloneStat(iso))!, /later\.txt/);
                assert.match(
                    execFileSync("git", ["status", "--porcelain"], { cwd: iso.clone, encoding: "utf8" }),
                    /^\?\? later\.txt$/m,
                    "cloneStat staged into the clone's index",
                );
            } finally {
                await removeClone(iso);
            }
        } finally {
            repo.remove();
        }
    });
});

// A foreground launch aborts on Esc; the abort must surface and leave no clone behind.
it("reports the abort and removes the half-made clone", async () => {
    const files = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`f${i}.txt`, "x\n"]));
    const repo = tempGitRepo(files);
    const clone = join(repo.dir, ".pi", "worktrees", "abort1");
    try {
        const early = new AbortController();
        early.abort();
        await assert.rejects(
            createIsolation(repo.dir, "abort1", early.signal),
            (error: Error) => error.name === "AbortError",
        );
        const abort = new AbortController();
        const creating = createIsolation(repo.dir, "abort1", abort.signal);
        // Abort once the clone is on disk, so the abort lands in the clone or the snapshot after it.
        for (let i = 0; i < 1000 && !existsSync(clone); i++) await new Promise((resolve) => setTimeout(resolve, 1));
        abort.abort();
        await assert.rejects(creating, (error: Error) => error.name === "AbortError");
        assert.equal(existsSync(clone), false, "the aborted launch left a clone behind");
    } finally {
        repo.remove();
    }
});

describe("applyClone", () => {
    // A real conflict keeps the clone, aborts the rebase, and leaves the main tree untouched.
    it("reports a conflict and leaves the main tree untouched", async () => {
        const repo = tempGitRepo({ "shared.txt": "base\n" });
        try {
            const iso = await createIsolation(repo.dir, "conflict1");
            try {
                writeFileSync(join(iso.clone, "shared.txt"), "delegate\n");
                execFileSync(
                    "git",
                    ["-c", "user.name=delegate", "-c", "user.email=delegate@localhost", "commit", "-am", "delegate"],
                    { cwd: iso.clone },
                );
                writeFileSync(join(repo.dir, "shared.txt"), "main\n");
                const result = await applyClone(iso);
                assert.equal(result.kind, "conflict");
                assert.deepEqual(result.files, ["shared.txt"]);
                assert.ok(result.snapshot);
                assert.equal(
                    readFileSync(join(repo.dir, "shared.txt"), "utf8"),
                    "main\n",
                    "conflict touched the main tree",
                );
                assert.equal(
                    execFileSync("git", ["status", "--porcelain"], { cwd: iso.clone, encoding: "utf8" }).trim(),
                    "",
                    "conflict left the clone mid-rebase",
                );
            } finally {
                await removeClone(iso);
            }
        } finally {
            repo.remove();
        }
    });
    // git-lfs writes under $GIT_DIR/lfs while cleaning and smudging, which the sandbox makes read-only for
    // the main repo; the apply must run those filters against the clone's store and still land real content.
    it.skipIf(!hasLfs)("applies LFS-tracked changes while the main repo's LFS store is unusable", async () => {
        for (const [key, value] of Object.entries(lfsFilter)) vi.stubEnv(key, value);
        const repo = tempGitRepo({ ".gitattributes": "*.bin filter=lfs\n", "old.bin": "old\n" });
        try {
            const iso = await createIsolation(repo.dir, "lfs1");
            try {
                // A file where git-lfs expects its directory blocks it for root too, which chmod does not.
                rmSync(join(repo.dir, ".git", "lfs"), { recursive: true, force: true });
                writeFileSync(join(repo.dir, ".git", "lfs"), "blocked\n");
                rmSync(join(iso.clone, "old.bin"));
                writeFileSync(join(iso.clone, "new.bin"), "new\n");
                const result = await applyClone(iso);
                assert.equal(result.kind, "applied");
                assert.equal(existsSync(join(repo.dir, "old.bin")), false, "the deleted LFS file is still there");
                assert.equal(readFileSync(join(repo.dir, "new.bin"), "utf8"), "new\n", "the new LFS file is a pointer");
            } finally {
                await removeClone(iso);
            }
        } finally {
            vi.unstubAllEnvs();
            repo.remove();
        }
    });
});
