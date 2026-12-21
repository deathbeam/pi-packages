import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { anchorAt, createHarness, fileText, type Harness } from "./helpers";

let h: Harness;

beforeAll(() => {
    h = createHarness();
});

afterAll(() => h.close());

describe("stale-anchor recovery", () => {
    it("merges a unique search window onto live content", async () => {
        const file = h.write("shift.ts", "const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\n");
        const pos = anchorAt(await h.readText(file), 2);
        // an external prepend shifts every line; the hunk's window stays unique
        h.write("shift.ts", "const zero = 0;\nconst one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\n");
        const result = await h.edit({ path: file, edits: [{ op: "replace", pos, lines: ["const two = 22;"] }] });
        assert.match(result.content[0].text, /Recovered stale anchors/);
        assert.match(result.content[0].text, /Verify the changed lines/);
        assert.equal(
            fileText(file),
            "const zero = 0;\nconst one = 1;\nconst two = 22;\nconst three = 3;\nconst four = 4;\n",
        );
    });

    it("refuses an ambiguous search window and writes nothing", async () => {
        const block = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
        const file = h.write("dup.ts", block.repeat(2) + "const a = 1;\n");
        const pos = anchorAt(await h.readText(file), 1);
        // external prepend (the anchor's context hash no longer matches, so recovery runs)
        // plus a repeated block: the hunk window [a,b,c,a] now matches three times
        const changed = "const zero = 0;\n" + block.repeat(3) + "const a = 1;\n";
        h.write("dup.ts", changed);
        await assert.rejects(
            h.edit({ path: file, edits: [{ op: "replace", pos, lines: ["const a = 111;"] }] }),
            (error: Error) => {
                assert.match(error.message, /E_STALE_ANCHOR/);
                assert.match(error.message, /Recovery attempted/);
                return true;
            },
        );
        assert.equal(fileText(file), changed);
    });

    it("keeps read snapshots recoverable across a broad grep", async () => {
        const file = h.write("evict-target.ts", "const one = 1;\nconst two = 2;\nconst three = 3;\n");
        const pos = anchorAt(await h.readText(file), 2);
        const many = join(h.dir, "many");
        mkdirSync(many);
        for (let i = 0; i < 10; i++) writeFileSync(join(many, `f${i}.ts`), `needle ${i}\n`);
        await h.grep({ pattern: "needle", path: many });
        h.write("evict-target.ts", "const zero = 0;\nconst one = 1;\nconst two = 2;\nconst three = 3;\n");
        const result = await h.edit({ path: file, edits: [{ op: "replace", pos, lines: ["const two = 22;"] }] });
        assert.match(result.content[0].text, /Recovered stale anchors/);
    });

    it("merges onto the live file and keeps its frame", async () => {
        const rows = Array.from({ length: 12 }, (_, i) => `r${i + 1}`);
        const file = h.write("recovery-note.ts", rows.join("\n") + "\n");
        const pos = anchorAt(await h.readText(file), 3);
        // the change sits far from EOF, so the anchor window does not reach it
        h.write("recovery-note.ts", "zero\n" + rows.join("\n") + "\n");
        const result = await h.edit({ path: file, edits: [{ op: "replace", pos, lines: ["R3a", "R3b"] }] });
        assert.match(result.content[0].text, /Recovered stale anchors/);
        const lines = fileText(file).split("\n");
        assert.deepEqual(lines.slice(0, 5), ["zero", "r1", "r2", "R3a", "R3b"]);
        assert.equal(lines.length, 15);
    });

    it("accepts a copied anchor with a trailing colon and no content hint", async () => {
        const file = h.write("colon-hint.ts", "const one = 1;\nconst two = 2;\nconst three = 3;\n");
        const pos = anchorAt(await h.readText(file), 2);
        const result = await h.edit({
            path: file,
            edits: [{ op: "replace", pos: `${pos}:`, lines: ["const two = 22;"] }],
        });
        assert.doesNotMatch(result.content[0].text, /E_STALE_ANCHOR/);
        assert.equal(fileText(file), "const one = 1;\nconst two = 22;\nconst three = 3;\n");
    });

    it("relocates a shifted anchor when other anchors come from the latest read", async () => {
        const rows = Array.from({ length: 20 }, (_, i) => `const row${i + 1} = ${i + 1};`);
        const file = h.write("mixed-generations.ts", rows.join("\n") + "\n");
        const oldRead = await h.readText(file);
        const shifted = anchorAt(oldRead, 15);
        // Our own edit above shifts line 15 down to 16 while keeping its 3-line hash.
        await h.edit({
            path: file,
            edits: [{ op: "prepend", pos: anchorAt(oldRead, 1), lines: ["const inserted = true;"] }],
        });
        const freshRead = await h.readText(file, { offset: 1, limit: 5 });
        await h.edit({
            path: file,
            edits: [
                { op: "replace", pos: anchorAt(freshRead, 2), lines: ["const row1 = 100;"] },
                { op: "replace", pos: shifted, lines: ["const row15 = 150;"] },
            ],
        });
        const lines = fileText(file).split("\n");
        assert.equal(lines[1], "const row1 = 100;");
        assert.equal(lines[15], "const row15 = 150;");
    });

    it("relocates an anchor whose neighbor changed after an earlier edit", async () => {
        const file = h.write("neighbor.ts", "line one\nline two\nline three\nline four\n");
        const oldRead = await h.readText(file);
        const two = anchorAt(oldRead, 2);
        await h.edit({
            path: file,
            edits: [{ op: "replace", pos: anchorAt(oldRead, 3), lines: ["LINE THREE CHANGED;"] }],
        });
        const result = await h.edit({
            path: file,
            edits: [{ op: "replace", pos: two, lines: ["LINE TWO CHANGED;"] }],
        });
        assert.match(result.content[0].text, /Recovered stale anchors/);
        assert.equal(fileText(file), "line one\nLINE TWO CHANGED;\nLINE THREE CHANGED;\nline four\n");
    });

    it("keeps an old read snapshot recoverable after more than four edits", async () => {
        const file = h.write("many-edits.ts", "target line\nneighbor v0\nconst tail = 0;\n");
        const oldRead = await h.readText(file);
        const target = anchorAt(oldRead, 1);
        for (let i = 1; i <= 6; i++) {
            const current = await h.readText(file, { offset: 2, limit: 1 });
            await h.edit({
                path: file,
                edits: [{ op: "replace", pos: anchorAt(current, 2), lines: [`neighbor v${i}`] }],
            });
        }
        const result = await h.edit({
            path: file,
            edits: [{ op: "replace", pos: target, lines: ["target updated"] }],
        });
        assert.match(result.content[0].text, /Recovered stale anchors/);
        assert.match(fileText(file), /^target updated\nneighbor v6\n/);
    });

    it("keeps snapshots for more than eight paths", async () => {
        const file = h.write("path-cap.ts", "const one = 1;\nconst two = 2;\nconst three = 3;\n");
        const pos = anchorAt(await h.readText(file), 2);
        for (let i = 0; i < 12; i++) {
            await h.read({ path: h.write(`path-cap-other-${i}.ts`, `const other${i} = ${i};\n`) });
        }
        h.write("path-cap.ts", "const one = 1;\nconst two = 22;\nconst three = 3;\n");
        // undo the external change so recovery must use the stored snapshot via a real shift
        h.write("path-cap.ts", "const zero = 0;\nconst one = 1;\nconst two = 2;\nconst three = 3;\n");
        const result = await h.edit({
            path: file,
            edits: [{ op: "replace", pos, lines: ["const two = 22;"] }],
        });
        assert.match(result.content[0].text, /Recovered stale anchors/);
        assert.equal(fileText(file), "const zero = 0;\nconst one = 1;\nconst two = 22;\nconst three = 3;\n");
    });

    it("refuses to relocate when the old line content is ambiguous in the live file", async () => {
        const file = h.write("ambiguous-shift.ts", "const same = 1;\nneighbor A\nconst same = 1;\nneighbor B\n");
        const oldRead = await h.readText(file);
        const pos = anchorAt(oldRead, 1);
        // Change the neighbor and shift the file so the old window no longer matches;
        // the target content appears twice, so relocation would be a coin flip.
        h.write("ambiguous-shift.ts", "head\nconst same = 1;\nneighbor A2\nconst same = 1;\nneighbor B\n");
        await assert.rejects(
            h.edit({ path: file, edits: [{ op: "replace", pos, lines: ["const same = 2;"] }] }),
            /E_STALE_ANCHOR/,
        );
    });

    it("refuses a shifted range when an earlier edit inserted lines inside it", async () => {
        const rows = Array.from({ length: 8 }, (_, i) => `row ${i + 1}`);
        const file = h.write("range-insert.ts", rows.join("\n") + "\n");
        const oldRead = await h.readText(file);
        const start = anchorAt(oldRead, 2);
        const end = anchorAt(oldRead, 5);
        await h.edit({
            path: file,
            edits: [{ op: "append", pos: anchorAt(oldRead, 3), lines: ["inserted"] }],
        });
        const before = fileText(file);
        await assert.rejects(
            h.edit({
                path: file,
                edits: [{ op: "replace", pos: start, end, lines: ["replacement"] }],
            }),
            /E_STALE_ANCHOR/,
        );
        assert.equal(fileText(file), before);
    });

    it("recovers a stale anchor that became out of range after an earlier deletion", async () => {
        const file = h.write("oob-shift.ts", "a\nb\nc\nd");
        const oldRead = await h.readText(file);
        const last = anchorAt(oldRead, 4);
        await h.edit({
            path: file,
            edits: [{ op: "replace", pos: anchorAt(oldRead, 1), lines: [] }],
        });
        const result = await h.edit({
            path: file,
            edits: [{ op: "replace", pos: last, lines: ["D"] }],
        });
        assert.match(result.content[0].text, /Recovered stale anchors/);
        assert.equal(fileText(file), "b\nc\nD");
    });

    it("does not downgrade a read path when it is grepped", async () => {
        const file = h.write("keep-read.ts", "const keep = 1;\nconst two = 2;\n");
        await h.read({ path: h.write("filler.ts", "filler\n") });
        const pos = anchorAt(await h.readText(file), 2);
        await h.grep({ pattern: "keep", path: file });
        for (let i = 0; i < 7; i++) {
            await h.read({ path: h.write(`other-${i}.ts`, `other ${i}\n`) });
        }
        h.write("keep-read.ts", "const zero = 0;\nconst keep = 1;\nconst two = 2;\n");
        const result = await h.edit({ path: file, edits: [{ op: "replace", pos, lines: ["const two = 22;"] }] });
        assert.match(result.content[0].text, /Recovered stale anchors/);
    });

    it("relocates stale append and prepend anchors onto shifted content", async () => {
        const file = h.write("shift-insert.ts", "const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\n");
        const oldRead = await h.readText(file);
        const appendPos = anchorAt(oldRead, 1);
        const prependPos = anchorAt(oldRead, 4);
        h.write(
            "shift-insert.ts",
            "const zero = 0;\nconst one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\n",
        );
        const result = await h.edit({
            path: file,
            edits: [
                { op: "append", pos: appendPos, lines: ["after one"] },
                { op: "prepend", pos: prependPos, lines: ["before four"] },
            ],
        });
        assert.match(result.content[0].text, /Recovered stale anchors/);
        assert.equal(
            fileText(file),
            "const zero = 0;\nconst one = 1;\nafter one\nconst two = 2;\nconst three = 3;\nbefore four\nconst four = 4;\n",
        );
    });

    it("surfaces edit conflicts from relocated edits instead of a stale-anchor error", async () => {
        const file = h.write("relocated-conflict.ts", "const one = 1;\nconst two = 2;\nconst three = 3;\n");
        const oldRead = await h.readText(file);
        const staleTwo = anchorAt(oldRead, 2);
        h.write("relocated-conflict.ts", "const zero = 0;\nconst one = 1;\nconst two = 2;\nconst three = 3;\n");
        const freshRead = await h.readText(file);
        await assert.rejects(
            h.edit({
                path: file,
                edits: [
                    { op: "replace", pos: staleTwo, lines: ["const two = 22;"] },
                    { op: "replace", pos: anchorAt(freshRead, 3), lines: ["const two = 222;"] },
                ],
            }),
            (error: Error) => {
                assert.match(error.message, /E_EDIT_CONFLICT/);
                assert.doesNotMatch(error.message, /E_STALE_ANCHOR|do not match any recent read/);
                return true;
            },
        );
    });
});
