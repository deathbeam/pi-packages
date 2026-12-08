import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { formatTokens } from "../src/tokens.ts";

describe("formatTokens", () => {
    it("writes small counts plain, zero included", () => {
        assert.equal(formatTokens(0), "0");
        assert.equal(formatTokens(999), "999");
    });

    it("keeps one decimal under 10k and rounds above it", () => {
        assert.equal(formatTokens(1000), "1.0k");
        assert.equal(formatTokens(9999), "10.0k");
        assert.equal(formatTokens(123_456), "123k");
    });

    it("keeps one decimal under 10M and rounds above it, as pi's footer does", () => {
        assert.equal(formatTokens(1_500_000), "1.5M");
        assert.equal(formatTokens(12_345_678), "12M");
        assert.equal(formatTokens(999_999_999), "1000M");
    });

    it("writes billions with one decimal", () => {
        assert.equal(formatTokens(1_000_000_000), "1.0B");
        assert.equal(formatTokens(5_706_000_000), "5.7B");
        assert.equal(formatTokens(19_638_000_000), "19.6B");
    });
});
