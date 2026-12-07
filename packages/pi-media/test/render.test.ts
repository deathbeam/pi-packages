import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterAll, describe, it } from "vitest";
import { cleanupTempDirs, getSettings, setMedia, tempDir } from "./helpers.ts";
import index, { hardBreaks } from "../index.ts";

const project = tempDir("pi-media-project-");
const tools: Record<string, any> = {};
const theme: any = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const longPrompt = ["START", ...Array(10).fill("a very detailed prompt"), "END"].join("\n");

index({ on: () => {}, registerTool: (tool: any) => (tools[tool.name] = tool), getSettings } as any);
setMedia({ generateImage: "inferhub/cb/gemini-3.0-pro-image" });
initTheme("dark");

function render(prompt: string, { expanded = false, width = 80 } = {}): string[] {
    const context = { expanded, cwd: project, keyHint: (_key: string, hint: string) => `ctrl+o ${hint}` };
    return tools.image_generate.renderCall({ prompt }, theme, context).render(width).map(stripVTControlCharacters);
}

afterAll(cleanupTempDirs);

describe("image_generate renderCall", () => {
    it("shows the configured model and a truncated prompt preview", () => {
        const rows = render(longPrompt, { width: 40 });
        assert.match(rows[0], /^image_generate inferhub/);
        assert.ok(
            rows.every((row) => visibleWidth(row) <= 40),
            "collapsed call overflows the width",
        );
        assert.match(rows.join("\n"), /START/);
        assert.doesNotMatch(rows.join("\n"), /END/, "collapsed prompt must be truncated");
        assert.match(rows.join("\n"), /2 more lines/);
    });

    it("shows the whole prompt when expanded", () => {
        const rendered = render(longPrompt, { expanded: true }).join("\n");
        assert.match(rendered, /^image_generate inferhub\/cb\/gemini-3\.0-pro-image/m);
        assert.match(rendered, /END/);
        assert.doesNotMatch(rendered, /more lines/);
    });

    it("shows only the title for a blank prompt", () => {
        const rows = render("   ");
        assert.equal(rows.length, 1);
        assert.match(rows[0].trim(), /^image_generate inferhub/);
    });
});

describe("hardBreaks", () => {
    it("turns a lone newline into a hard break, but not inside a fence", () => {
        assert.equal(hardBreaks("a\nb"), "a  \nb");
        assert.equal(hardBreaks("```\na\nb\n```"), "```\na\nb\n```");
    });
});

describe("renderCall", () => {
    // pi renders every component every frame, so a call keeps its rows until the width changes.
    it("reuses a frame's rows until the width changes", () => {
        const context = { expanded: false, cwd: project, keyHint: () => "" };
        const container: any = tools.image_generate.renderCall({ prompt: longPrompt }, theme, context);
        const body = container.children.at(-1);
        const frame = body.render(80);
        assert.equal(body.render(80), frame, "the second frame rendered the rows again");
        assert.notEqual(body.render(40), frame, "a narrower width re-wrapped them");
    });
});
