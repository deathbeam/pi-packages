import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { mediaSettings } from "../index.ts";
import { splitModel } from "../src/generate.ts";

describe("splitModel", () => {
    it("splits at the first slash so ids may contain slashes", () => {
        assert.deepEqual(splitModel("inferhub/cb/gemini-3.0-pro-image"), {
            provider: "inferhub",
            id: "cb/gemini-3.0-pro-image",
        });
        assert.deepEqual(splitModel("anthropic/claude-haiku-4-5"), {
            provider: "anthropic",
            id: "claude-haiku-4-5",
        });
    });

    it("rejects values without a provider or an id", () => {
        for (const value of ["no-provider", "/leading", "trailing/"]) {
            assert.throws(() => splitModel(value), /must be/, value);
        }
    });
});

describe("mediaSettings", () => {
    // pi merges the global and project settings files, so a project key already overrode its global one.
    it("reads the merged settings pi hands over", () => {
        assert.deepEqual(mediaSettings({ media: { vision: "anthropic/v", outputDir: "g" } }), {
            vision: "anthropic/v",
            outputDir: "g",
        });
        assert.deepEqual(
            mediaSettings({
                media: { vision: "c/d", generateImage: "inferhub/g", generateSpeech: "openai/tts-1", outputDir: "out" },
            }),
            { vision: "c/d", generateImage: "inferhub/g", generateSpeech: "openai/tts-1", outputDir: "out" },
        );
    });

    it("ignores non-string and empty settings", () => {
        assert.deepEqual(mediaSettings({ media: { vision: 1, generateImage: null, outputDir: "" } }), {});
        assert.deepEqual(mediaSettings({ media: {} }), {});
    });

    it("returns nothing without a media object", () => {
        assert.deepEqual(mediaSettings({}), {});
        assert.deepEqual(mediaSettings({ media: "vision" }), {});
    });
});
