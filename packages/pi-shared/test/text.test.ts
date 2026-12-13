import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { resultText, sanitizeOutput, textParts } from "../src/text.ts";

describe("textParts", () => {
    it("reads a plain string content as one part", () => {
        assert.deepEqual(textParts("hello"), ["hello"]);
    });

    it("keeps the text parts of a content array in order", () => {
        assert.deepEqual(
            textParts([
                { type: "text", text: "a" },
                { type: "image", data: "..." },
                { type: "text", text: "b" },
            ]),
            ["a", "b"],
        );
    });

    it("keeps an empty text part, which is a line of its own", () => {
        assert.deepEqual(textParts([{ type: "text", text: "" }]), [""]);
    });

    it("drops a part whose text is not a string", () => {
        assert.deepEqual(textParts([{ type: "text" }, { type: "text", text: 3 }, null, "raw"]), []);
    });

    it("reads no parts from a missing or scalar content", () => {
        assert.deepEqual(textParts(undefined), []);
        assert.deepEqual(textParts(null), []);
        assert.deepEqual(textParts(42), []);
        assert.deepEqual(textParts([]), []);
    });
});

describe("resultText", () => {
    it("joins the parts with a newline", () => {
        assert.equal(
            resultText({
                content: [
                    { type: "text", text: "first" },
                    { type: "text", text: "second" },
                ],
            }),
            "first\nsecond",
        );
    });

    it("reads an empty result as an empty string", () => {
        assert.equal(resultText({ content: [] }), "");
        assert.equal(resultText({ content: undefined }), "");
    });

    it("reads a string content as it is", () => {
        assert.equal(resultText({ content: "as is" }), "as is");
    });
});

describe("sanitizeOutput", () => {
    it("strips the escape sequences a terminal would execute", () => {
        assert.equal(sanitizeOutput("\x1b[J\x1b[3F\r\n\x1b[?1h\x1b=\x1b(Bok"), "\nok");
    });

    it("strips other string sequences, and an unterminated one up to the end of its line", () => {
        assert.equal(sanitizeOutput("a\x1bPq#0;2;0;0;0\x1b\\b"), "ab");
        assert.equal(sanitizeOutput("\x1b]8;;file:///a\nnext"), "\nnext");
    });

    it("strips colours and hyperlinks, keeping their text", () => {
        assert.equal(
            sanitizeOutput("\x1b[0;31mfatal\x1b[m: \x1b]8;;file:///a.cs\x1b\\a.cs\x1b]8;;\x07"),
            "fatal: a.cs",
        );
    });

    it("drops control characters but tabs and newlines", () => {
        assert.equal(sanitizeOutput("a\rb\u0008c\td\n\u007f\u009b\ufff9e"), "abc\td\ne");
    });
});
