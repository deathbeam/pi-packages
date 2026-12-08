import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { resultText, textParts } from "../src/text.ts";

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
