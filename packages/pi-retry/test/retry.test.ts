import assert from "node:assert/strict";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, it } from "vitest";
import extension from "../index.ts";

function handler() {
    let captured: any;
    extension({
        on: (_event: string, fn: any) => {
            captured = fn;
        },
    } as any);
    return captured as (event: any, ctx: any) => any;
}

function message(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
    return {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "example",
        model: "model-1",
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "error",
        errorMessage: "odd gateway blip",
        timestamp: Date.now(),
        ...overrides,
    };
}

function ctx(overrides: Record<string, unknown> = {}) {
    return {
        signal: undefined,
        getContextUsage: () => ({ tokens: 0, contextWindow: 200000, percent: 0 }),
        ...overrides,
    };
}

const run = (msg: AssistantMessage, context = ctx()) => handler()({ type: "message_end", message: msg }, context);

describe("pi-retry", () => {
    it("prefixes an unknown error so core retry matches it", () => {
        const result = run(message());
        assert.equal(result?.message.errorMessage, "[pi-retry] provider returned error: odd gateway blip");
        assert.equal(isRetryableAssistantError(result.message), true);
    });

    it("leaves an already retryable error alone", () => {
        assert.equal(run(message({ errorMessage: "overloaded" })), undefined);
    });

    it("leaves an auth error alone", () => {
        assert.equal(run(message({ errorMessage: "401 Invalid API key" })), undefined);
    });

    it("leaves an aborted stop alone", () => {
        assert.equal(run(message({ stopReason: "aborted", errorMessage: "odd gateway blip" })), undefined);
    });

    it("leaves an error alone when the signal is aborted", () => {
        const controller = new AbortController();
        controller.abort();
        assert.equal(run(message(), ctx({ signal: controller.signal })), undefined);
    });

    it("leaves an already tagged error alone", () => {
        assert.equal(run(message({ errorMessage: "[pi-retry] provider returned error: odd gateway blip" })), undefined);
    });

    it("leaves a non-error alone", () => {
        assert.equal(run(message({ stopReason: "stop", errorMessage: undefined })), undefined);
    });
});
