import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { formatCost } from "../src/cost.ts";

describe("formatCost", () => {
    it("writes zero with its cents and keeps four decimals under a cent", () => {
        assert.equal(formatCost(0), "$0.00");
        assert.equal(formatCost(0.0042), "$0.0042");
    });

    it("writes cents up to a hundred dollars and whole dollars with group marks above", () => {
        assert.equal(formatCost(0.23), "$0.23");
        assert.equal(formatCost(12.34), "$12.34");
        assert.equal(formatCost(1234.56), "$1,235");
    });
});
