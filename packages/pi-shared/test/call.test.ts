import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import type { Component } from "@earendil-works/pi-tui";
import { describe, it } from "vitest";
import { callRenderer, COLLAPSED_LINES, formatSearchCall } from "../src/view.ts";
import { keyHint, plainTheme } from "./helpers.ts";

/** Rendered rows without colors and without the padding every row carries to the width. */
const rows = (component: Component, width = 80) =>
    component.render(width).map((line) => stripVTControlCharacters(line).trimEnd());

describe("callRenderer", () => {
    const render = (toolName: string, identity: string, body: string, maxLines = 10, expanded = false) =>
        callRenderer(
            toolName,
            () => identity,
            () => body,
            maxLines,
        )({}, plainTheme, { expanded, keyHint });

    it("puts the identity beside the bold tool name over the markdown body", () => {
        assert.deepEqual(rows(render("delegate_steer", "job 1234", "line one\nline two")), [
            "delegate_steer job 1234",
            "",
            "line one",
            "line two",
        ]);
    });

    it("reads identity and body from the call args", () => {
        const renderCall = callRenderer(
            "plan_get",
            (args, theme) => theme.fg("accent", args.plan),
            (args) => args.text,
        );
        assert.deepEqual(
            rows(renderCall({ plan: "my-plan", text: "body" }, plainTheme, { expanded: false, keyHint })),
            ["plan_get my-plan", "", "body"],
        );
    });

    it("passes the render context to the identity callback", () => {
        const renderCall = callRenderer("delegate", (args, _theme, context) => {
            const cwd = context.cwd === args.cwd ? "" : ` ${args.cwd}`;
            return `${args.agent}${cwd}`;
        });
        assert.deepEqual(
            rows(renderCall({ agent: "worker", cwd: "/b" }, plainTheme, { expanded: false, keyHint, cwd: "/a" })),
            ["delegate worker /b"],
        );
    });

    it("passes the render context to the body callback", () => {
        const renderCall = callRenderer(
            "delegate",
            () => "",
            (_args, _theme, context) => `${context.expanded ? "expanded" : "collapsed"} ${context.cwd}`,
        );
        assert.deepEqual(rows(renderCall({}, plainTheme, { expanded: true, keyHint, cwd: "/repo" })), [
            "delegate",
            "",
            "expanded /repo",
        ]);
    });

    it("returns nothing but the body when the tool name is empty", () => {
        assert.deepEqual(rows(render("", "", "only body")), ["only body"]);
    });

    it("skips a blank body", () => {
        assert.deepEqual(rows(render("plan_get", "my plan", "  \n")), ["plan_get my plan"]);
    });

    it("caps the body and hints at the rest unless expanded", () => {
        const text = Array.from({ length: 4 }, (_, i) => `row ${i + 1}`).join("\n\n");
        assert.deepEqual(rows(render("t", "", text, 2)).slice(1), [
            "",
            "row 1",
            "",
            "... (5 more lines, «key»to expand)",
        ]);
        assert.equal(rows(render("t", "", text, 2, true)).length, 9);
    });

    it("defaults the cap to COLLAPSED_LINES rows", () => {
        const body = Array.from({ length: COLLAPSED_LINES + 2 }, (_, i) => `row ${i + 1}`).join("\n");
        const renderCall = callRenderer(
            "t",
            () => "",
            () => body,
        );
        const rendered = rows(renderCall({}, plainTheme, { expanded: false, keyHint }));
        assert.equal(rendered.length, 1 + 1 + COLLAPSED_LINES + 1);
        assert.equal(rendered.at(-1), "... (2 more lines, «key»to expand)");
    });
});

describe("formatSearchCall", () => {
    it("shows the quoted query and every present option after the tool name", () => {
        assert.equal(
            formatSearchCall(plainTheme, "web_search", "pi extensions", [
                ["site", "github.com"],
                ["limit", undefined],
                ["after", "2026-01-01"],
            ]),
            'web_search "pi extensions" site github.com after 2026-01-01',
        );
    });

    it("shows the name alone without a query", () => {
        assert.equal(formatSearchCall(plainTheme, "web_search", undefined, []), "web_search");
    });

    it("colors the name, the query and the options differently", () => {
        const colored: [string, string][] = [];
        const theme: any = {
            fg: (color: string, text: string) => {
                colored.push([color, text]);
                return text;
            },
            bold: (text: string) => text,
        };
        formatSearchCall(theme, "web_search", "q", [["limit", "5"]]);
        assert.deepEqual(colored, [
            ["toolTitle", "web_search"],
            ["accent", '"q"'],
            ["toolOutput", " limit 5"],
        ]);
    });
});
