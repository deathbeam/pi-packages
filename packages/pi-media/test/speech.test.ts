import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { generateSpeech } from "../src/speech.ts";

const realFetch = globalThis.fetch;
const bytes = Buffer.from([0x49, 0x44, 0x33, 0x04]);
const options = {
    provider: "openai",
    id: "tts-1",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "secret",
    input: "hello",
};
let request: { url: string; init: any } | undefined;

/** Stubs fetch with one response; the body is sent as bytes unless it is a string. */
function stubFetch(body: any, initWith: ResponseInit = { status: 200 }) {
    globalThis.fetch = (async (url: string, init: any) => {
        request = { url: String(url), init };
        return new Response(body, initWith);
    }) as any;
}

afterEach(() => {
    globalThis.fetch = realFetch;
    request = undefined;
});

function lastRequest() {
    if (!request) throw new Error("no request was sent");
    return request;
}

describe("generateSpeech", () => {
    it("returns the raw bytes as base64 for the OpenAI shape", async () => {
        stubFetch(bytes);
        const audio = await generateSpeech(options);
        assert.deepEqual(audio, { data: bytes.toString("base64"), mimeType: "audio/mpeg" });
        assert.equal(lastRequest().url, "https://api.openai.com/v1/audio/speech");
        assert.equal(lastRequest().init.headers.Authorization, "Bearer secret");
        assert.deepEqual(JSON.parse(lastRequest().init.body), {
            model: "tts-1",
            input: "hello",
            voice: "alloy",
            response_format: "mp3",
        });
    });

    it("sends the chosen format, voice and speed", async () => {
        stubFetch(bytes);
        const audio = await generateSpeech({ ...options, voice: "nova", format: "wav", speed: 1.5 });
        assert.equal(audio.mimeType, "audio/wav");
        assert.deepEqual(JSON.parse(lastRequest().init.body), {
            model: "tts-1",
            input: "hello",
            voice: "nova",
            response_format: "wav",
            speed: 1.5,
        });
    });

    it("reads Mistral's JSON audio_data with a voice id", async () => {
        stubFetch(JSON.stringify({ audio_data: bytes.toString("base64") }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
        const audio = await generateSpeech({ ...options, provider: "mistral", baseUrl: "https://api.mistral.ai" });
        assert.deepEqual(audio, { data: bytes.toString("base64"), mimeType: "audio/mpeg" });
        assert.equal(lastRequest().url, "https://api.mistral.ai/v1/audio/speech");
        assert.deepEqual(JSON.parse(lastRequest().init.body), {
            model: "tts-1",
            input: "hello",
            voice_id: "gb_jane_neutral",
            response_format: "mp3",
        });
    });

    it("throws with the status when the provider fails", async () => {
        stubFetch('{"error":"bad voice"}', { status: 400 });
        await assert.rejects(generateSpeech(options), /400.*bad voice/s);
    });

    it("throws when Mistral returns no audio", async () => {
        stubFetch(JSON.stringify({ audio_data: "" }));
        await assert.rejects(generateSpeech({ ...options, provider: "mistral" }), /no audio data/);
    });

    it("rejects an unknown format before calling the provider", async () => {
        stubFetch(bytes);
        await assert.rejects(generateSpeech({ ...options, format: "ogg" }), /Unsupported audio format "ogg"/);
        assert.equal(request, undefined);
    });
});
