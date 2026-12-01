import assert from "node:assert/strict";
import { afterAll, afterEach, describe, it } from "vitest";
import { compactionModel } from "../src/compaction.ts";
import { cleanup, fire, loadExtension, setSettings } from "./helpers.ts";

afterAll(cleanup);

afterEach(() => setSettings({}));

/** Settings whose `<key>.compaction` is `value`. */
function configured(value: unknown, key = "context"): Record<string, unknown> {
    return { [key]: { compaction: value } };
}

describe("context.compaction parsing", () => {
    it("splits provider, model id and thinking level", () => {
        assert.deepEqual(compactionModel(configured("openrouter/google/gemini-flash:low")), {
            value: "openrouter/google/gemini-flash:low",
            provider: "openrouter",
            id: "google/gemini-flash",
            thinking: "low",
        });
        assert.deepEqual(compactionModel(configured("ollama/llama3:8b")), {
            value: "ollama/llama3:8b",
            provider: "ollama",
            id: "llama3:8b",
            thinking: undefined,
        });
    });

    it("gives a value without a provider an empty provider", () => {
        assert.deepEqual(compactionModel(configured("no-provider")), {
            value: "no-provider",
            provider: "",
            id: "no-provider",
            thinking: undefined,
        });
    });

    it("does not read the removed archive.compaction key", () => {
        assert.equal(compactionModel(configured("openrouter/google/gemini-flash:low", "archive")), undefined);
    });

    it("ignores non-string and empty values", () => {
        assert.equal(compactionModel(configured(1)), undefined);
        assert.equal(compactionModel(configured("")), undefined);
        assert.equal(compactionModel({}), undefined);
    });
});

describe("compaction with the configured model", () => {
    it("warns and keeps the session model when the model does not resolve", async () => {
        // pi merged the global and project files, so the project's value is the one in hand.
        setSettings(configured("openrouter/google/gemini-flash:low"));
        const notices: Array<{ message: string; level: string }> = [];
        const { handlers } = await loadExtension();
        const outcome = await fire(
            handlers,
            "session_before_compact",
            { preparation: {}, customInstructions: undefined, signal: new AbortController().signal },
            {
                hasUI: true,
                ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
                modelRegistry: { find: () => undefined },
            },
        );
        assert.equal(outcome, undefined);
        assert.deepEqual(notices, [
            {
                level: "warning",
                message:
                    'context.compaction "openrouter/google/gemini-flash:low" does not resolve to a known model; using the session model',
            },
        ]);
    });
});
