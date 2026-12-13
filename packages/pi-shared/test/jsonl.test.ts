import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, it } from "vitest";
import { jsonlLines } from "../src/jsonl.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-shared-jsonl-"));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function fixture(name: string, content: string): string {
    const file = join(dir, name);
    writeFileSync(file, content);
    return file;
}

async function collect(file: string, options?: Parameters<typeof jsonlLines>[1]): Promise<string[]> {
    const lines: string[] = [];
    for await (const line of jsonlLines(file, options)) lines.push(line);
    return lines;
}

describe("jsonlLines", () => {
    it("splits on LF only and strips a trailing CR", async () => {
        const file = fixture("crlf.jsonl", "one\r\ntwo\n\nthree\r\n");
        assert.deepEqual(await collect(file), ["one", "two", "", "three"]);
    });

    it("yields a final line without a newline, but no extra line after a trailing one", async () => {
        assert.deepEqual(await collect(fixture("no-newline.jsonl", "one\ntwo")), ["one", "two"]);
        assert.deepEqual(await collect(fixture("newline.jsonl", "one\n")), ["one"]);
        assert.deepEqual(await collect(fixture("empty.jsonl", "")), []);
    });

    it("keeps U+2028 and U+2029 inside a JSON string on one line", async () => {
        const first = JSON.stringify({ type: "message", message: { role: "user", content: "a\u2028b\u2029c" } });
        const file = fixture("separators.jsonl", `${first}\n{"second":true}\n`);
        const lines = await collect(file);
        assert.equal(lines.length, 2);
        assert.deepEqual(JSON.parse(lines[0]!), {
            type: "message",
            message: { role: "user", content: "a\u2028b\u2029c" },
        });
    });

    it("skips a line over maxLineBytes, counting it once even across chunks", async () => {
        let oversized = 0;
        const file = fixture("oversized.jsonl", "12345678\n123456789\nok\n");
        const lines = await collect(file, {
            maxLineBytes: 8,
            highWaterMark: 4,
            onOversized: () => oversized++,
        });
        assert.deepEqual(lines, ["12345678", "ok"]);
        assert.equal(oversized, 1);
    });

    it("skips an oversized final line without a newline", async () => {
        let oversized = 0;
        const file = fixture("oversized-final.jsonl", "ok\n123456789");
        assert.deepEqual(await collect(file, { maxLineBytes: 8, onOversized: () => oversized++ }), ["ok"]);
        assert.equal(oversized, 1);
    });

    it("ends iteration when the consumer breaks", async () => {
        const file = fixture("many.jsonl", "one\ntwo\nthree\nfour\n");
        const seen: string[] = [];
        for await (const line of jsonlLines(file, { highWaterMark: 2 })) {
            seen.push(line);
            break;
        }
        assert.deepEqual(seen, ["one"]);
    });

    it("rejects on a read error", async () => {
        await assert.rejects(collect(join(dir, "missing.jsonl")), { code: "ENOENT" });
    });
});
