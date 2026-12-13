import assert from "node:assert/strict";
import fs from "node:fs";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import { archiveCtx, deny, projB, removeArchive, root, search } from "./helpers.ts";

afterAll(removeArchive);

// fs stubs replace overloaded signatures, so patch through a loose alias.
const promises = fs.promises as any;
const realFs = { readdir: promises.readdir, stat: promises.stat, createReadStream: fs.createReadStream };
// jsonlLines binds createReadStream by name, so an fs stub cannot fail its reads; fail the generator instead.
const readFailure = vi.hoisted(() => ({ mode: "off" as string }));
vi.mock("@deathbeam/pi-shared", async (importOriginal) => {
    const actual: any = await importOriginal();
    return {
        ...actual,
        jsonlLines: async function* (file: string, options?: any) {
            if (readFailure.mode === "throw") throw new Error("read failed");
            if (readFailure.mode === "yieldThrow") {
                yield '{"type":"message","message":{"role":"user","content":"x"}}';
                throw new Error("read failed");
            }
            yield* actual.jsonlLines(file, options);
        },
    };
});
afterEach(() => {
    promises.readdir = realFs.readdir;
    promises.stat = realFs.stat;
    fs.createReadStream = realFs.createReadStream;
    readFailure.mode = "off";
});

describe("archive access errors", () => {
    it("propagates permission errors on the archive root instead of reporting a clean miss", async () => {
        promises.readdir = async (dir: any, opts: any) => {
            if (dir === root) throw deny("EACCES");
            return realFs.readdir(dir, opts);
        };
        await assert.rejects(search({ query: "jwt" }), { code: "EACCES" });
    });

    it("keeps matches from readable projects when one project dir is unreadable", async () => {
        promises.readdir = async (dir: any, opts: any) => {
            if (dir === projB) throw deny("EACCES");
            return realFs.readdir(dir, opts);
        };
        const partial = await search({ query: "jwt" });
        assert.ok(partial.details.matchCount > 0);
        assert.equal(partial.details.truncated, true);
        assert.match(partial.text, /Search incomplete/);
    });

    it("reports how many discovered files were actually scanned", async () => {
        readFailure.mode = "yieldThrow";
        const partial = await search({ query: "jwt" });
        assert.equal(partial.details.truncated, true);
        assert.ok(partial.details.filesTotal > partial.details.filesScanned);
        assert.match(
            partial.text,
            new RegExp(`scanned ${partial.details.filesScanned} of ${partial.details.filesTotal} files`),
        );
    });
});

describe("aborted signal", () => {
    it("yields zero matches and an incomplete scan", async () => {
        const ac = new AbortController();
        ac.abort();
        const aborted = await search({ query: "jwt" }, archiveCtx(), ac.signal);
        assert.equal(aborted.details.matchCount, 0);
        assert.equal(aborted.details.truncated, true);
        assert.match(aborted.text, /Search incomplete/);
    });
});

describe("file stat errors", () => {
    it.each([
        { code: "ENOENT", outcome: "a skipped file", truncated: false, text: /No matches for "jwt" in 0 scanned/ },
        { code: "EACCES", outcome: "an incomplete scan", truncated: true, text: /Search incomplete/ },
    ])("treats $code as $outcome", async ({ code, truncated, text }) => {
        promises.stat = async () => {
            throw deny(code);
        };
        const result = await search({ query: "jwt" });
        assert.equal(result.details.matchCount, 0);
        assert.equal(result.details.truncated, truncated);
        assert.match(result.text, text);
    });
});

describe("read errors", () => {
    it("reports an incomplete scan rather than a definitive miss", async () => {
        readFailure.mode = "throw";
        const failed = await search({ query: "missing", session: "projA" });
        assert.match(failed.text, /No matches for "missing"/);
        assert.match(failed.text, /Search incomplete/);
    });
});
