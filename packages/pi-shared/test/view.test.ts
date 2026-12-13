import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, it } from "vitest";
import {
    capLines,
    cappedRows,
    COLLAPSED_LINES,
    hardBreaks,
    markdownRows,
    moreLines,
    STATUS_STYLE,
} from "../src/view.ts";
import { keyHint, plainTheme } from "./helpers.ts";

const strip = (line: string) => stripVTControlCharacters(line);

describe("moreLines", () => {
    it("renders pi's own expand hint wording", () => {
        assert.equal(moreLines(plainTheme, 3, keyHint), "... (3 more lines, «key»to expand)");
    });

    it("wraps the text in the muted color", () => {
        const colored: [string, string][] = [];
        const theme: any = {
            fg: (color: string, text: string) => {
                colored.push([color, text]);
                return text;
            },
        };
        moreLines(theme, 1, keyHint);
        assert.deepEqual(colored, [
            ["muted", "... (1 more lines,"],
            ["muted", ")"],
        ]);
    });
});

describe("capLines", () => {
    it("caps an empty list to nothing hidden", () => {
        assert.deepEqual(capLines([], 10), { shown: [], hidden: 0 });
    });

    it("hides nothing at exactly the cap", () => {
        assert.deepEqual(capLines(["a", "b"], 2), { shown: ["a", "b"], hidden: 0 });
    });

    it("counts what is over the cap", () => {
        assert.deepEqual(capLines(["a", "b", "c"], 2), { shown: ["a", "b"], hidden: 1 });
    });

    it("shows everything under an infinite cap, the expanded case", () => {
        assert.deepEqual(capLines(["a", "b", "c"], Infinity), { shown: ["a", "b", "c"], hidden: 0 });
    });

    it("hides everything under a zero cap", () => {
        assert.deepEqual(capLines(["a"], 0), { shown: [], hidden: 1 });
    });
});

describe("hardBreaks", () => {
    it("turns a lone newline into a hard break", () => {
        assert.equal(hardBreaks("a\nb"), "a  \nb");
    });

    it("leaves a list, a heading and a fence alone", () => {
        assert.equal(hardBreaks("a\n- item\nb"), "a  \n- item\nb");
        assert.equal(hardBreaks("# title\nb"), "# title\nb");
        assert.equal(hardBreaks("```\na\nb\n```"), "```\na\nb\n```");
    });

    it("leaves the last line unsuffixed", () => {
        assert.equal(hardBreaks("a\nb\n"), "a  \nb\n");
    });

    it("handles empty and single-line text", () => {
        assert.equal(hardBreaks(""), "");
        assert.equal(hardBreaks("only"), "only");
    });
});

describe("markdownRows", () => {
    it("renders one hard-broken line per row instead of joining them", () => {
        assert.deepEqual(markdownRows("a\nb", 80).map(strip), ["a", "b"]);
    });

    it("wraps a long paragraph to the width", () => {
        const rows = markdownRows("word ".repeat(10).trim(), 20);
        assert.ok(rows.length > 1, "a paragraph wider than the width stayed on one row");
        assert.ok(
            rows.every((row) => visibleWidth(row) <= 20),
            "a row overflows the width",
        );
    });

    it("counts a wide character as two columns", () => {
        const rows = markdownRows("日本語", 4);
        assert.ok(
            rows.every((row) => visibleWidth(row) <= 4),
            "a wide character overflowed the width",
        );
        assert.match(rows.map(strip).join(""), /日/);
    });

    it("trims the padding the renderer adds", () => {
        assert.ok(
            markdownRows("a", 80).every((row) => !row.endsWith(" ")),
            "a row kept its padding",
        );
    });

    it("treats a zero width as one column", () => {
        assert.equal(markdownRows("a", 0).length, 1);
    });

    it("colors plain text with the given color function", () => {
        assert.deepEqual(markdownRows("hello world", 80, (text) => `<<${text}>>`).map(strip), ["<<hello world>>"]);
    });
});
describe("cappedRows", () => {
    const rows = (count: number) => Array.from({ length: count }, (_, index) => `row ${index}`);

    it("adds the hint row when the body is over the cap", () => {
        const component = cappedRows(() => rows(12), 10, plainTheme, keyHint);
        const rendered = component.render(80).map(strip);
        assert.equal(rendered.length, 11);
        assert.equal(rendered.at(-1), "... (2 more lines, «key»to expand)");
    });

    it("adds no hint row at exactly the cap", () => {
        const component = cappedRows(() => rows(10), 10, plainTheme, keyHint);
        assert.equal(component.render(80).length, 10);
    });

    it("shows the whole body when expanded", () => {
        const component = cappedRows(() => rows(40), Infinity, plainTheme, keyHint);
        assert.equal(component.render(80).length, 40);
    });

    it("fits the hint row to a narrow width", () => {
        const component = cappedRows(() => rows(20), 2, plainTheme, keyHint);
        const hint = component.render(10).at(-1)!;
        assert.ok(visibleWidth(hint) <= 10, "the hint row overflowed the width");
    });

    // pi renders every component every frame, so the body is computed once per width.
    it("renders its body once per width", () => {
        let renders = 0;
        const component = cappedRows(
            (width) => {
                renders++;
                return [`${width} columns`];
            },
            10,
            plainTheme,
            keyHint,
        );
        const rendered = component.render(80);
        assert.deepEqual(rendered, ["80 columns"]);
        assert.equal(component.render(80), rendered, "the same rows were rendered again");
        assert.notEqual(component.render(40), rendered, "the width is not part of the key");
        assert.equal(renders, 2);
    });

    it("forgets its rows when invalidated", () => {
        let renders = 0;
        const component = cappedRows(() => [`row ${renders++}`], 10, plainTheme, keyHint);
        component.render(80);
        component.invalidate!();
        assert.deepEqual(component.render(80), ["row 1"]);
    });
});

describe("STATUS_STYLE", () => {
    it("pairs every delegate job and plan task status with its glyph and color", () => {
        assert.deepEqual(STATUS_STYLE, {
            running: { glyph: "◐", color: "warning" },
            done: { glyph: "✓", color: "success" },
            failed: { glyph: "✗", color: "error" },
            interrupted: { glyph: "⏸", color: "warning" },
            cancelled: { glyph: "✗", color: "muted" },
            pending: { glyph: "○", color: "muted" },
            in_progress: { glyph: "◐", color: "warning" },
            completed: { glyph: "✓", color: "success" },
            blocked: { glyph: "✗", color: "error" },
        });
    });
});

describe("COLLAPSED_LINES", () => {
    it("is the ten rows pi caps a collapsed tool result at", () => {
        assert.equal(COLLAPSED_LINES, 10);
    });
});
