import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { afterAll, describe, it } from "vitest";
import { DEFAULT_MAX_BYTES, renderDiff } from "@earendil-works/pi-coding-agent";
import { cappedRows, COLLAPSED_LINES, hardBreaks, STATUS_STYLE } from "@deathbeam/pi-shared";
import {
    appendOutput,
    capDiff,
    idleSegment,
    jobLine,
    limitOutput,
    piDiff,
    reportText,
    resultPreview,
    statusText,
    toolCallDetail,
    usageFromMessages,
    usageLine,
    usageStats,
    widgetJobs,
} from "../src/format.ts";
import { cleanup, keyHint, themeStub } from "./helpers.ts";

afterAll(cleanup);

const bare = { fg: (_color: string, text: string) => text } as any;

describe("statusText", () => {
    it("knows every job status", () => {
        for (const status of ["cancelled", "done", "failed", "interrupted", "running"] as const)
            assert.ok(STATUS_STYLE[status], status);
    });

    // One vocabulary: every status renders through statusText, and only the running one is a progress mark.
    it("marks only the running status with pi-plan's progress glyph", () => {
        assert.equal(statusText(bare, "running"), "◐");
        assert.notEqual(statusText(bare, "failed"), statusText(bare, "running"), "failed borrowed the progress mark");
    });
});

describe("hardBreaks", () => {
    it("turns a lone newline into a hard break, but not inside a fence", () => {
        assert.equal(hardBreaks("a\nb"), "a  \nb");
        assert.equal(hardBreaks("a\n- item\nb"), "a  \n- item\nb");
        assert.equal(hardBreaks("```\na\nb\n```"), "```\na\nb\n```");
    });
});

describe("appendOutput", () => {
    // A wrapped paragraph turns one source line into many rows; the cap counts rows, so the card stays bounded.
    it("caps rendered rows, not source lines", () => {
        const { theme } = themeStub();
        const children: any[] = [];
        appendOutput(
            { addChild: (child: any) => children.push(child) } as any,
            "word ".repeat(120).trim(),
            false,
            theme,
            keyHint,
        );
        const rows = children.flatMap((child) => child.render(40));
        assert.equal(rows.length, COLLAPSED_LINES + 1);
        assert.match(rows.at(-1)!, /more lines/);
    });
});

describe("piDiff", () => {
    // A git unified diff must convert to pi's `+-<padded num> content` format before renderDiff colors it.
    const unified = [
        "diff --git a/x.ts b/x.ts",
        "index 111..222 100644",
        "--- a/x.ts",
        "+++ b/x.ts",
        "@@ -1,4 +1,5 @@",
        " line1",
        "-old2",
        "+new2",
        "+new2b",
        " line3",
        "\\ No newline at end of file",
    ].join("\n");
    const converted = piDiff(unified).split("\n");

    it("rewrites a unified diff into pi's line format", () => {
        assert.deepEqual(converted, ["x.ts", " 1 line1", "-2 old2", "+2 new2", "+3 new2b", " 4 line3"]);
        for (const line of converted.slice(1)) assert.match(line, /^([-+ ]) *\d+ /);
    });

    it("renders added and removed lines unlike context", () => {
        const codes = renderDiff(piDiff(unified))
            .split("\n")
            .map((line) => /^\u001b\[([0-9;]+)m/.exec(line)?.[1]);
        assert.ok(codes[2] !== codes[1] && codes[3] !== codes[1], "added/removed lines must not render as context");
    });

    // One line-number width for the whole diff, so a later hunk with wider numbers stays aligned.
    it("pads the line numbers of every hunk to one width", () => {
        const multiHunk = [
            "diff --git a/y.ts b/y.ts",
            "--- a/y.ts",
            "+++ b/y.ts",
            "@@ -1,2 +1,2 @@",
            "-a",
            "+b",
            " c",
            "@@ -98,2 +98,2 @@",
            "-d",
            "+e",
            " f",
        ].join("\n");
        assert.deepEqual(piDiff(multiHunk).split("\n"), [
            "y.ts",
            "- 1 a",
            "+ 1 b",
            "  2 c",
            "    ...",
            "-98 d",
            "+98 e",
            " 99 f",
        ]);
    });
});

describe("usageStats", () => {
    it("formats tokens and elapsed time", () => {
        assert.equal(usageStats({}, 0), "0s");
        assert.equal(usageStats({ contextTokens: 900 }, 42000), "900 · 42s");
        assert.equal(usageStats({ contextTokens: 1234 }, 0), "1.2k · 0s");
        assert.equal(usageStats({ contextTokens: 200000 }, 0), "200k · 0s");
        assert.equal(usageStats({ contextTokens: 2400 }, 1000), "2.4k · 1s");
        assert.equal(
            usageStats({ toolCalls: 3, contextTokens: 2400, contextWindow: 200000 } as any, 42000),
            "2.4k/200k · 42s",
        );
        assert.equal(usageStats({}, 65000), "1m 05s");
        assert.equal(usageStats({}, 3720000), "1h 02m");
    });
});

describe("usageFromMessages", () => {
    it("totals a job's usage the way pi's footer does", () => {
        const messages = [
            { role: "user", content: "hi" },
            { role: "assistant", usage: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 1 } } },
            {
                role: "assistant",
                usage: {
                    input: 16,
                    output: 4300,
                    cacheRead: 73000,
                    cacheWrite: 26000,
                    totalTokens: 99016,
                    cost: { total: 0.231 },
                },
            },
            {
                role: "toolResult",
                usage: { input: 4000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
            },
        ] as any;
        assert.deepEqual(usageFromMessages(messages), {
            input: 5016,
            output: 4300,
            cacheRead: 73000,
            cacheWrite: 26000,
            cost: 1.241,
            cacheHit: (73000 / 99016) * 100,
            contextTokens: 99016,
        });
    });

    it("ignores aborted answers for context and falls back to the live sample", () => {
        const aborted = { role: "assistant", stopReason: "aborted", usage: { input: 5, output: 5, totalTokens: 10 } };
        assert.equal(usageFromMessages([aborted] as any, 37).contextTokens, 37);
        assert.equal(usageFromMessages([aborted] as any).contextTokens, undefined);
    });
});

describe("usageLine", () => {
    const usage = {
        input: 16,
        output: 4300,
        cacheRead: 73000,
        cacheWrite: 26000,
        cost: 0.231,
        cacheHit: 73.7257,
        contextTokens: 946000,
    };

    it("formats the totals like pi's footer", () => {
        assert.equal(usageLine(bare, usage, 1000000), "↑16 ↓4.3k R73k W26k CH73.7% $0.23 94.6%/1.0M");
    });

    it("colors the context percent past pi's thresholds", () => {
        const { theme, colored } = themeStub();
        const job = (contextTokens: number) => usageLine(theme, { ...usage, contextTokens }, 1000000);

        assert.equal(job(500000), "↑16 ↓4.3k R73k W26k CH73.7% $0.23 50.0%/1.0M");
        assert.equal(colored.length, 0);
        assert.equal(job(800000), "↑16 ↓4.3k R73k W26k CH73.7% $0.23 80.0%/1.0M");
        assert.deepEqual(colored.at(-1), ["warning", "80.0%/1.0M"]);
        assert.equal(job(950000), "↑16 ↓4.3k R73k W26k CH73.7% $0.23 95.0%/1.0M");
        assert.deepEqual(colored.at(-1), ["error", "95.0%/1.0M"]);
    });

    it("shows an unknown percent as ? like pi", () => {
        assert.equal(
            usageLine(bare, { ...usage, contextTokens: undefined }, 1000000),
            "↑16 ↓4.3k R73k W26k CH73.7% $0.23 ?/1.0M",
        );
        assert.equal(usageLine(bare, { ...usage, contextTokens: 5 }), "↑16 ↓4.3k R73k W26k CH73.7% $0.23 ?/0");
    });
});

describe("toolCallDetail", () => {
    it("names the interesting argument of each tool", () => {
        assert.equal(toolCallDetail("bash", { command: "npm test\nsecond" }), "npm test");
        assert.equal(toolCallDetail("read", { path: "src/a.ts" }), "src/a.ts");
        assert.equal(toolCallDetail("edit", { path: "src/a.ts" }), "src/a.ts");
        assert.equal(toolCallDetail("grep", { pattern: "foo", path: "src" }), "/foo/ in src");
        assert.equal(toolCallDetail("ls", {}), ".");
        assert.equal(toolCallDetail("bash", undefined), "");
    });

    it("names the plan and task of every plan tool", () => {
        for (const name of ["plan", "plan_task", "plan_update", "plan_get", "plan_list"])
            assert.equal(toolCallDetail(name, { plan: "foo", task: "t2" }), "foo t2", name);
        assert.equal(toolCallDetail("plan_get", { plan: "foo", task: "null" }), "foo");
        assert.equal(toolCallDetail("plan_list", {}), "");
    });
});

describe("toolCallDetail expanded", () => {
    it("cuts a shell command to its first line collapsed and returns it whole expanded", () => {
        assert.equal(toolCallDetail("bash", { command: "npm test\nsecond line\nthird" }), "npm test");
        assert.equal(
            toolCallDetail("bash", { command: "npm test\nsecond line\nthird" }, true),
            "npm test\nsecond line\nthird",
        );
        assert.equal(toolCallDetail("powershell", { command: "a\nb" }), "a");
        assert.equal(toolCallDetail("powershell", { command: "a\nb" }, true), "a\nb");
        assert.equal(toolCallDetail("bash", undefined, true), "");
    });

    it("leaves every other tool's detail unchanged when expanded", () => {
        const args = { path: "src/a.ts", content: "first line\nsecond line" };
        assert.equal(toolCallDetail("write", args), "src/a.ts");
        assert.equal(toolCallDetail("write", args, true), "src/a.ts");
    });
});

describe("resultPreview", () => {
    it("previews text, skips images and truncates long output", () => {
        assert.equal(resultPreview({ content: [{ type: "text", text: "\n  12 passing\n" }] }), "12 passing");
        assert.equal(resultPreview({ content: [{ type: "image", data: "x" }] }), undefined);
        assert.equal(resultPreview({ content: [{ type: "text", text: "x".repeat(200) }] })!.length, 120);
    });

    it("strips the control sequences a captured result carries", () => {
        assert.equal(
            resultPreview({ content: [{ type: "text", text: "\x1b[J\x1b[3F\r\n\x1b[K[\x1b[32m✓0\x1b[m" }] }),
            "[✓0",
        );
    });
});

describe("reportText", () => {
    it("reports a finished job with its stats and output", () => {
        assert.equal(
            reportText({
                id: "a1b2c3d4",
                agent: "explorer",
                description: "find callers",
                toolCalls: 2,
                contextTokens: 2400,
                contextWindow: 200000,
                elapsedMs: 65000,
                output: "done",
            }),
            'Delegate "explorer" (job a1b2c3d4, 2.4k/200k · 1m 05s) finished.\n\ndone',
        );
    });

    it("reports a job without output or stats", () => {
        assert.equal(
            reportText({ id: "a1b2c3d4", agent: "explorer", description: "x", toolCalls: 0, elapsedMs: 1000 }),
            'Delegate "explorer" (job a1b2c3d4, 1s) finished.',
        );
    });

    it("reports a failure with the revive hint", () => {
        assert.equal(
            reportText({
                id: "a1b2c3d4",
                agent: "explorer",
                description: "x",
                toolCalls: 1,
                elapsedMs: 1000,
                error: "boom",
            }),
            'Delegate "explorer" (job a1b2c3d4, 1s) failed: boom\nTo continue this job, call delegate_steer with id a1b2c3d4 and a message.',
        );
    });
});

describe("jobLine", () => {
    it("joins description, tokens and elapsed time", () => {
        assert.equal(jobLine({ description: "find callers" }, 42000), "find callers · 42s");
        assert.equal(jobLine({}, 0), "0s");
        assert.equal(jobLine({ description: "x", toolCalls: 3, contextTokens: 2400 } as any, 42000), "x · 2.4k · 42s");
    });
});

describe("idleSegment", () => {
    it("shows time since last output for a running job only", () => {
        assert.equal(idleSegment({ status: "running", lastOutputAt: 1000 }, 13000), " / 12s");
        assert.equal(idleSegment({ status: "done", lastOutputAt: 1000 }, 13000), "");
        assert.equal(
            idleSegment({ status: "running" }, 13000),
            "",
            "a restored job without lastOutputAt shows no idle time",
        );
    });
});

describe("widgetJobs", () => {
    it("shows the newest five jobs", () => {
        assert.deepEqual(widgetJobs([1, 2, 3, 4, 5]), { shown: [1, 2, 3, 4, 5], hidden: 0 });
        assert.deepEqual(widgetJobs([1, 2, 3, 4, 5, 6, 7, 8, 9]), { shown: [5, 6, 7, 8, 9], hidden: 4 });
    });
});

describe("limitOutput", () => {
    it("leaves short output alone", () => {
        assert.equal(limitOutput("ok"), "ok");
    });

    // The cut lands on a line boundary, so no multi-byte character is split.
    it("keeps the head up to pi's limits and saves the rest to a file it names", () => {
        const full = Array.from({ length: 900 }, (_, index) => `line ${index} ${"あ".repeat(20)}`).join("\n");
        assert.ok(Buffer.byteLength(full, "utf8") > DEFAULT_MAX_BYTES);
        const capped = limitOutput(full);
        const [head, notice] = capped.split("\n\n[Output truncated: ");
        assert.ok(full.startsWith(head!) && head!.length > 0);
        assert.match(notice!, /^\d+ of 900 lines \(\d+\.\dKB of \d+\.\dKB\)\. Full output saved to: .+]$/);
        const path = /Full output saved to: (.+)]$/.exec(notice!)![1]!;
        try {
            assert.equal(readFileSync(path, "utf8"), full);
        } finally {
            rmSync(path);
        }
    });
});

describe("capDiff", () => {
    // The cap keeps the truncation marker out of the patch a diff renderer parses.
    it("caps a huge patch and reports it outside the diff", () => {
        const bigPatch =
            `diff --git a/big b/big\n--- a/big\n+++ b/big\n@@ -1,1 +1,2 @@\n a\n+${"x".repeat(400)}\n`.repeat(400);
        const cappedDiff = capDiff(bigPatch);
        assert.ok(cappedDiff.diff.length < bigPatch.length);
        assert.doesNotMatch(cappedDiff.diff, /Output truncated/);
        assert.match(cappedDiff.note!, /Output truncated/);
        assert.doesNotMatch(piDiff(cappedDiff.diff), /Output truncated/);
        assert.doesNotMatch(cappedDiff.note!, /saved to/);
    });
});

describe("cappedRows", () => {
    // render() runs every frame, so a body is rendered once per width and a frame only reuses the rows it has.
    it("renders a body once per width", () => {
        const { theme } = themeStub();
        let renders = 0;
        const body = cappedRows(
            (width) => {
                renders++;
                return [`${width} columns`, "second row"];
            },
            COLLAPSED_LINES,
            theme,
            keyHint,
        );
        const rows = body.render(80);
        assert.deepEqual(rows, ["80 columns", "second row"]);
        assert.equal(body.render(80), rows, "the same rows were rendered again");
        assert.notEqual(body.render(40), rows, "the width is not part of the key");
        assert.equal(renders, 2);
    });
});
