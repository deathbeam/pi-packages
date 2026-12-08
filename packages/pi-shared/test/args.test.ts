import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { argText, callArg, dropNullOptionals } from "../src/args.ts";

describe("argText", () => {
    it("trims a string arg", () => {
        assert.equal(argText("  job 1 "), "job 1");
    });

    it("reads the literal null a strict model sends as an omitted optional", () => {
        assert.equal(argText("null"), "");
        assert.equal(argText(" NULL "), "NULL", "an upper-case null is a real value");
    });

    it("reads anything that is not a string as absent", () => {
        assert.equal(argText(undefined), "");
        assert.equal(argText(null), "");
        assert.equal(argText(3), "");
        assert.equal(argText({ id: 1 }), "");
    });
});

describe("callArg", () => {
    it("keeps a string arg", () => {
        assert.equal(callArg("search text"), "search text");
    });

    it("stringifies a number arg", () => {
        assert.equal(callArg(25), "25");
        assert.equal(callArg(0), "0", "a zero limit is a value, not an omission");
    });

    it("reads absent, empty and the literal null as unset", () => {
        assert.equal(callArg(undefined), undefined);
        assert.equal(callArg(null), undefined);
        assert.equal(callArg(""), undefined);
        assert.equal(callArg("null"), undefined);
    });

    it("reads a non-scalar arg as unset", () => {
        assert.equal(callArg(true), undefined);
        assert.equal(callArg(["a"]), undefined);
    });
});

describe("dropNullOptionals", () => {
    it("drops null and the literal null", () => {
        assert.deepEqual(dropNullOptionals({ query: "q", limit: null, offset: "null" }, ["limit", "offset"]), {
            query: "q",
        });
    });

    it("drops a bare null pi coerced into a one-element array", () => {
        assert.deepEqual(dropNullOptionals({ image: ["null"] }, ["image"]), {});
    });

    it("keeps an array with a real value", () => {
        assert.deepEqual(dropNullOptionals({ image: ["null", "b.png"] }, ["image"]), { image: ["null", "b.png"] });
    });

    it("touches only the keys it is given, so a required param named null survives", () => {
        assert.deepEqual(dropNullOptionals({ pattern: "null", path: "null" }, ["path"]), { pattern: "null" });
    });

    it("keeps a false or zero optional", () => {
        assert.deepEqual(dropNullOptionals({ live: false, max: 0 }, ["live", "max"]), { live: false, max: 0 });
    });

    it("returns the object it cleaned, so a caller can keep chaining", () => {
        const params = { limit: "null" };
        assert.equal(dropNullOptionals(params, ["limit"]), params);
    });

    it("leaves an object alone when no key is listed", () => {
        assert.deepEqual(dropNullOptionals({ limit: "null" }, []), { limit: "null" });
    });
});
