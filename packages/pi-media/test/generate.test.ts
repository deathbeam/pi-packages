import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, it, vi } from "vitest";
import { cleanupTempDirs, getSettings, setMedia, tempDir } from "./helpers.ts";
import index from "../index.ts";
import { saveMedia } from "../src/generate.ts";

const project = tempDir("pi-media-project-");
const tools: Record<string, any> = {};
const realFetch = globalThis.fetch;
let requests: { url: string; init: any }[] = [];
const usages: any[] = [];

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngB64 = png.toString("base64");

const openaiModel = {
    provider: "inferhub",
    id: "glm",
    api: "openai-completions",
    baseUrl: "https://api.inferhub.dev/v1",
};
const googleModel = {
    provider: "google",
    id: "gemini-3.5-flash",
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
};
const openrouterModel = {
    provider: "openrouter",
    id: "anthropic/claude-haiku-4.5",
    api: "anthropic-messages",
    baseUrl: "https://openrouter.ai/api",
};

const openaiSettings = { generateImage: "inferhub/cb/gemini-3.0-pro-image", outputDir: "out" };
const googleSettings = { generateImage: "google/gemini-3.0-pro-image", outputDir: "out" };
const openrouterSettings = { generateImage: "openrouter/google/gemini-2.5-flash-image", outputDir: "out" };

function modelRegistry(model: any, headers: Record<string, string> = {}) {
    return {
        getAll: () => [model],
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "secret", headers }),
        getRegisteredProviderConfig: () => undefined,
        getModelOfType: () => undefined,
    };
}

/** A registry whose one registered image model is `imageModel`; generation is stubbed by `generateImagesImpl`. */
function imageRegistry(imageModel: any, generateImagesImpl: any) {
    return {
        getAll: () => [
            {
                provider: imageModel.provider,
                id: "chat-1",
                api: "openai-completions",
                baseUrl: "https://chat.example/v1",
            },
        ],
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "secret", headers: {} }),
        getRegisteredProviderConfig: () => undefined,
        getModelOfType: (type: string, provider: string, id: string) =>
            type === "image" && provider === imageModel.provider && id === imageModel.id ? imageModel : undefined,
        generateImages: generateImagesImpl,
    };
}

function context(model: any = openaiModel, registry: any = modelRegistry(model)) {
    return {
        cwd: project,
        ui: { notify: () => {} },
        modelRegistry: registry,
        sessionManager: { getSessionId: () => "session-1" },
    };
}

/** Stubs fetch with a queue of responses; a function is called and its Response returned as-is. */
function stubFetch(...responses: any[]) {
    requests = [];
    globalThis.fetch = (async (url: string, init: any) => {
        requests.push({ url: String(url), init });
        const response = responses.shift();
        if (typeof response === "function") return response();
        return new Response(JSON.stringify(response), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    }) as any;
}

async function generateImage(params: any, responses: any[] = [], ctx: any = context(), signal?: AbortSignal) {
    stubFetch(...responses);
    return tools.image_generate.execute("tool-1", params, signal, undefined, ctx);
}

function lastRequest() {
    return requests.at(-1)!;
}

index({
    on: () => {},
    registerTool: (tool: any) => (tools[tool.name] = tool),
    getSettings,
    appendUsage: (record: any) => usages.push(record),
} as any);

beforeEach(() => {
    setMedia(openaiSettings);
    usages.length = 0;
});

afterEach(() => {
    globalThis.fetch = realFetch;
});

afterAll(cleanupTempDirs);

describe("image_generate", () => {
    it("sends the configured model, prompt, size and headers", async () => {
        const ctx = context(openaiModel, modelRegistry(openaiModel, { "x-extra": "yes" }));
        const result = await generateImage(
            { prompt: "a cat", size: "1024x1024" },
            [{ data: [{ b64_json: pngB64 }] }],
            ctx,
        );
        assert.equal(lastRequest().url, "https://api.inferhub.dev/v1/images/generations");
        assert.equal(lastRequest().init.headers.Authorization, "Bearer secret");
        assert.equal(lastRequest().init.headers["x-extra"], "yes");
        assert.deepEqual(JSON.parse(lastRequest().init.body), {
            model: "cb/gemini-3.0-pro-image",
            prompt: "a cat",
            n: 1,
            size: "1024x1024",
        });
        const saved = result.details.paths[0];
        assert.match(saved, /^out\/image-\d+-1-[0-9a-f]{8}\.png$/);
        assert.deepEqual(readFileSync(join(project, saved)), png);
        assert.deepEqual(result.content, [
            { type: "text", text: `![generated image](${saved})` },
            { type: "image", data: pngB64, mimeType: "image/png" },
        ]);
    });

    it("prefers the registered provider config over the provider's first model", async () => {
        const registry = {
            getAll: () => [
                { provider: "inferhub", id: "ag", api: "anthropic-messages", baseUrl: "https://api.inferhub.dev" },
            ],
            getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "secret", headers: {} }),
            getRegisteredProviderConfig: () => ({ api: "openai-completions", baseUrl: "https://api.inferhub.dev/v1" }),
            getModelOfType: () => undefined,
        };
        await generateImage({ prompt: "a cat" }, [{ data: [{ b64_json: pngB64 }] }], context(openaiModel, registry));
        assert.equal(lastRequest().url, "https://api.inferhub.dev/v1/images/generations");
        assert.equal(JSON.parse(lastRequest().init.body).model, "cb/gemini-3.0-pro-image");
    });

    it("downloads a URL result and keeps the response content type", async () => {
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
        const result = await generateImage({ prompt: "a cat" }, [
            { data: [{ url: "https://cdn.example/img" }] },
            () => new Response(jpeg, { status: 200, headers: { "content-type": "image/jpeg" } }),
        ]);
        assert.equal(lastRequest().url, "https://cdn.example/img");
        assert.match(result.details.paths[0], /^out\/image-\d+-1-[0-9a-f]{8}\.jpg$/);
        assert.deepEqual(readFileSync(join(project, result.details.paths[0])), jpeg);
    });

    it("posts input images to the edits endpoint as multipart fields", async () => {
        writeFileSync(join(project, "in.png"), png);
        await generateImage({ prompt: "make it red", image: ["in.png"] }, [{ data: [{ b64_json: pngB64 }] }]);
        const body = lastRequest().init.body;
        assert.equal(lastRequest().url, "https://api.inferhub.dev/v1/images/edits");
        assert.ok(body instanceof FormData);
        assert.equal(body.get("model"), "cb/gemini-3.0-pro-image");
        assert.equal(body.get("prompt"), "make it red");
        const uploaded = body.get("image");
        assert.ok(uploaded instanceof File);
        assert.equal(uploaded.size, png.length);
    });

    it("forwards the abort signal to the provider", async () => {
        const controller = new AbortController();
        await generateImage({ prompt: "a cat" }, [{ data: [{ b64_json: pngB64 }] }], context(), controller.signal);
        assert.equal(lastRequest().init.signal, controller.signal);
    });

    it("propagates provider error bodies", async () => {
        await assert.rejects(
            generateImage({ prompt: "x" }, [() => new Response('{"error":"bad model"}', { status: 400 })]),
            /400.*bad model/s,
        );
    });

    it("surfaces provider auth failures", async () => {
        const registry = {
            getAll: () => [openaiModel],
            getApiKeyAndHeaders: async () => ({ ok: false, error: "no credential for inferhub" }),
            getRegisteredProviderConfig: () => undefined,
            getModelOfType: () => undefined,
        };
        await assert.rejects(generateImage({ prompt: "x" }, [], context(openaiModel, registry)), /no credential/);
    });

    it("fails for a provider pi does not know", async () => {
        await assert.rejects(
            generateImage({ prompt: "x" }, [], context({ provider: "other", id: "m", api: "a", baseUrl: "b" })),
            /not known to pi/,
        );
    });

    it("asks for media.generateImage when it is unset", async () => {
        setMedia({});
        await assert.rejects(generateImage({ prompt: "x" }), /media\.generateImage/);
    });

    it("fills the Google generateContent request with x-goog-api-key", async () => {
        setMedia(googleSettings);
        writeFileSync(join(project, "in.png"), png);
        await generateImage(
            { prompt: "a cat", image: ["in.png"] },
            [{ candidates: [{ content: { parts: [{ inlineData: { data: pngB64, mimeType: "image/png" } }] } }] }],
            context(googleModel),
        );
        assert.equal(
            lastRequest().url,
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.0-pro-image:generateContent",
        );
        assert.equal(lastRequest().init.headers["x-goog-api-key"], "secret");
        assert.equal(lastRequest().init.headers.Authorization, undefined);
        assert.deepEqual(JSON.parse(lastRequest().init.body), {
            contents: [
                {
                    role: "user",
                    parts: [{ inline_data: { mime_type: "image/png", data: pngB64 } }, { text: "a cat" }],
                },
            ],
            generationConfig: { responseModalities: ["IMAGE"] },
        });
    });

    it("reads Google's snake_case inline_data response", async () => {
        setMedia(googleSettings);
        const result = await generateImage(
            { prompt: "a cat" },
            [{ candidates: [{ content: { parts: [{ inline_data: { data: pngB64, mime_type: "image/png" } }] } }] }],
            context(googleModel),
        );
        assert.deepEqual(result.content[1], { type: "image", data: pngB64, mimeType: "image/png" });
    });

    it("posts unregistered OpenRouter models to chat completions with modalities", async () => {
        setMedia(openrouterSettings);
        writeFileSync(join(project, "in.png"), png);
        await generateImage(
            { prompt: "a cat", image: ["in.png"] },
            [{ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${pngB64}` } }] } }] }],
            context(openrouterModel),
        );
        assert.equal(lastRequest().url, "https://openrouter.ai/api/v1/chat/completions");
        assert.equal(lastRequest().init.headers.Authorization, "Bearer secret");
        assert.deepEqual(JSON.parse(lastRequest().init.body), {
            model: "google/gemini-2.5-flash-image",
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "image_url", image_url: { url: `data:image/png;base64,${pngB64}` } },
                        { type: "text", text: "a cat" },
                    ],
                },
            ],
            modalities: ["image", "text"],
        });
    });

    it("delegates a registered image model to pi's generateImages and records its usage", async () => {
        setMedia({ generateImage: "radius/flux-3-image", outputDir: "out" });
        writeFileSync(join(project, "in.png"), png);
        const imageModel = {
            provider: "radius",
            id: "flux-3-image",
            api: "pi-image",
            baseUrl: "https://radius.example/v1",
            type: "image",
            input: ["text", "image"],
            output: ["image"],
        };
        const usage = {
            input: 3,
            output: 4,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 7,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.05, totalFromProvider: true },
        };
        const calls: any[] = [];
        const registry = imageRegistry(imageModel, async (model: any, inputContext: any, options: any) => {
            calls.push({ model, context: inputContext, options });
            return {
                provider: "radius",
                model: model.id,
                output: [{ type: "image", data: pngB64, mimeType: "image/png" }],
                stopReason: "stop",
                usage,
            };
        });
        const result = await generateImage(
            { prompt: "a cat", image: ["in.png"], size: "1.5K" },
            [],
            context(imageModel, registry),
        );
        // Delegation replaces the fetch path entirely; editing rides along as an image input block.
        assert.equal(requests.length, 0);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].model, imageModel);
        assert.deepEqual(calls[0].context, {
            input: [
                { type: "text", text: "a cat" },
                { type: "image", data: pngB64, mimeType: "image/png" },
            ],
        });
        assert.equal(calls[0].options.size, "1.5K");
        assert.equal(calls[0].options.sessionId, "session-1");
        assert.deepEqual(usages, [{ kind: "image", provider: "radius", model: "flux-3-image", usage }]);
        assert.deepEqual(readFileSync(join(project, result.details.paths[0])), png);
    });

    it("delegates any registered image model and forwards pixel sizes unchanged", async () => {
        setMedia({ generateImage: "media/image-v1", outputDir: "out" });
        const imageModel = {
            provider: "media",
            id: "image-v1",
            api: "media-images",
            baseUrl: "https://media.example/v1",
            type: "image",
            input: ["text", "image"],
            output: ["image", "text"],
        };
        const calls: any[] = [];
        const registry = imageRegistry(imageModel, async (model: any, inputContext: any, options: any) => {
            calls.push({ model, context: inputContext, options });
            return {
                provider: "media",
                model: model.id,
                output: [
                    { type: "text", text: "here you go" },
                    { type: "image", data: pngB64, mimeType: "image/png" },
                ],
                stopReason: "stop",
            };
        });
        const result = await generateImage({ prompt: "a cat", size: "1024x1024" }, [], context(imageModel, registry));
        assert.equal(requests.length, 0);
        assert.equal(calls[0].model, imageModel);
        assert.equal(calls[0].options.size, "1024x1024");
        assert.equal(calls[0].options.sessionId, "session-1");
        // No usage reported, so nothing is recorded; text blocks are dropped, images still save.
        assert.deepEqual(usages, []);
        assert.deepEqual(result.content[1], { type: "image", data: pngB64, mimeType: "image/png" });
    });

    it("surfaces a delegated error and still records its usage", async () => {
        setMedia({ generateImage: "media/image-v1", outputDir: "out" });
        const imageModel = {
            provider: "media",
            id: "image-v1",
            api: "media-images",
            baseUrl: "https://media.example/v1",
            type: "image",
            input: ["text", "image"],
            output: ["image"],
        };
        const registry = imageRegistry(imageModel, async () => ({
            provider: "media",
            model: imageModel.id,
            output: [],
            stopReason: "error",
            errorMessage: "model not found",
            usage: { input: 3 },
        }));
        await assert.rejects(generateImage({ prompt: "x" }, [], context(imageModel, registry)), /model not found/);
        assert.deepEqual(usages, [{ kind: "image", provider: "media", model: imageModel.id, usage: { input: 3 } }]);
    });

    it("fails when a delegated result holds no images", async () => {
        setMedia({ generateImage: "media/image-v1", outputDir: "out" });
        const imageModel = {
            provider: "media",
            id: "image-v1",
            api: "media-images",
            baseUrl: "https://media.example/v1",
            type: "image",
            input: ["text"],
            output: ["image", "text"],
        };
        const registry = imageRegistry(imageModel, async () => ({
            provider: "media",
            model: imageModel.id,
            output: [{ type: "text", text: "nope" }],
            stopReason: "stop",
        }));
        await assert.rejects(generateImage({ prompt: "x" }, [], context(imageModel, registry)), /returned no images/);
    });

    it("delegates a registered image model whose provider has no chat models", async () => {
        setMedia({ generateImage: "media/image-v1", outputDir: "out" });
        const imageModel = {
            provider: "media",
            id: "image-v1",
            api: "media-images",
            baseUrl: "https://media.example/v1",
            type: "image",
            input: ["text", "image"],
            output: ["image"],
        };
        const registry = imageRegistry(imageModel, async () => ({
            provider: "media",
            model: imageModel.id,
            output: [{ type: "image", data: pngB64, mimeType: "image/png" }],
            stopReason: "stop",
        }));
        registry.getAll = () => [];
        const result = await generateImage({ prompt: "a cat" }, [], context(imageModel, registry));
        assert.equal(requests.length, 0);
        assert.deepEqual(result.content[1], { type: "image", data: pngB64, mimeType: "image/png" });
    });

    it("uses a registered image model even when the chat sibling's auth fails", async () => {
        setMedia({ generateImage: "media/image-v1", outputDir: "out" });
        const imageModel = {
            provider: "media",
            id: "image-v1",
            api: "media-images",
            baseUrl: "https://media.example/v1",
            type: "image",
            input: ["text", "image"],
            output: ["image"],
        };
        const calls: any[] = [];
        const registry = imageRegistry(imageModel, async (model: any, inputContext: any, options: any) => {
            calls.push({ model, context: inputContext, options });
            return {
                provider: "media",
                model: model.id,
                output: [{ type: "image", data: pngB64, mimeType: "image/png" }],
                stopReason: "stop",
            };
        });
        // The registry's chat sibling has no credentials; the image model's own auth must not be gated on it.
        registry.getApiKeyAndHeaders = async () => ({ ok: false, error: "no credential for media chat" }) as any;
        const result = await generateImage({ prompt: "a cat" }, [], context(imageModel, registry));
        assert.equal(requests.length, 0);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].model, imageModel);
        assert.deepEqual(result.content[1], { type: "image", data: pngB64, mimeType: "image/png" });
    });

    it("fails when the provider returns no image data", async () => {
        await assert.rejects(generateImage({ prompt: "x" }, [{ data: [] }]), /no images/);
        setMedia(googleSettings);
        await assert.rejects(
            generateImage({ prompt: "x" }, [{ candidates: [] }], context(googleModel)),
            /no image data/,
        );
    });

    it('drops null and "null" optional params', async () => {
        await generateImage({ prompt: "a cat", image: null, size: null }, [{ data: [{ b64_json: pngB64 }] }]);
        assert.deepEqual(JSON.parse(lastRequest().init.body), {
            model: "cb/gemini-3.0-pro-image",
            prompt: "a cat",
            n: 1,
        });
        await generateImage({ prompt: "a cat", image: "null", size: "null" }, [{ data: [{ b64_json: pngB64 }] }]);
        assert.deepEqual(JSON.parse(lastRequest().init.body), {
            model: "cb/gemini-3.0-pro-image",
            prompt: "a cat",
            n: 1,
        });
        await generateImage({ prompt: "a cat", image: ["null"] }, [{ data: [{ b64_json: pngB64 }] }]);
        assert.equal(lastRequest().url, "https://api.inferhub.dev/v1/images/generations");
        assert.deepEqual(JSON.parse(lastRequest().init.body), {
            model: "cb/gemini-3.0-pro-image",
            prompt: "a cat",
            n: 1,
        });
    });
});

describe("input image trust boundary", () => {
    it("refuses paths outside the working directory", async () => {
        const outside = join(tmpdir(), `pi-media-outside-${Date.now()}.png`);
        writeFileSync(outside, png);
        await assert.rejects(generateImage({ prompt: "x", image: [outside] }), /inside the working directory/);
        rmSync(outside);
    });

    it("refuses missing and non-image files", async () => {
        await assert.rejects(generateImage({ prompt: "x", image: ["missing.png"] }), /not found/);
        writeFileSync(join(project, "notes.txt"), "text");
        await assert.rejects(generateImage({ prompt: "x", image: ["notes.txt"] }), /must be a png/);
    });

    it("refuses images over 20 MB before reading them", async () => {
        writeFileSync(join(project, "big.png"), Buffer.alloc(20 * 1024 * 1024 + 1));
        await assert.rejects(generateImage({ prompt: "x", image: ["big.png"] }), /larger than 20 MB/);
    });
});

describe("saveMedia", () => {
    it("uses the default output dir and unique file names", () => {
        const saved = saveMedia(
            project,
            ".pi/media",
            [
                { data: pngB64, mimeType: "image/png" },
                { data: pngB64, mimeType: "image/jpeg" },
            ],
            "image",
        );
        assert.equal(saved.length, 2);
        assert.notEqual(saved[0], saved[1]);
        assert.match(saved[0], /^\.pi\/media\/image-\d+-1-[0-9a-f]{8}\.png$/);
        assert.match(saved[1], /^\.pi\/media\/image-\d+-2-[0-9a-f]{8}\.jpg$/);
    });

    it("keeps both files when two saves land in the same millisecond", () => {
        const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
        try {
            const first = saveMedia(project, ".pi/media", [{ data: pngB64, mimeType: "image/png" }], "image");
            const second = saveMedia(
                project,
                ".pi/media",
                [{ data: Buffer.from([1, 2, 3]).toString("base64"), mimeType: "audio/mpeg" }],
                "audio",
            );
            assert.notEqual(first[0], second[0]);
            assert.match(second[0], /^\.pi\/media\/audio-\d+-1-[0-9a-f]{8}\.mp3$/);
            assert.deepEqual(readFileSync(join(project, first[0])), png);
            assert.deepEqual(readFileSync(join(project, second[0])), Buffer.from([1, 2, 3]));
        } finally {
            now.mockRestore();
        }
    });
});

describe("path output", () => {
    it("writes to the given path, creating its parent", async () => {
        const result = await generateImage({ prompt: "a cat", path: "nested/hello.png" }, [
            { data: [{ b64_json: pngB64 }] },
        ]);
        assert.deepEqual(result.details.paths, ["nested/hello.png"]);
        assert.deepEqual(readFileSync(join(project, "nested/hello.png")), png);
        assert.deepEqual(result.content[0], { type: "text", text: "![generated image](nested/hello.png)" });
    });

    it("refuses paths outside the working directory", async () => {
        const outside = join(tmpdir(), `pi-media-outside-${Date.now()}.png`);
        const responses = [{ data: [{ b64_json: pngB64 }] }];
        await assert.rejects(generateImage({ prompt: "x", path: outside }, responses), /inside the working directory/);
        await assert.rejects(generateImage({ prompt: "x", path: "../escape.png" }, responses), /inside the working/);
    });

    it("refuses a path whose parent symlinks outside the working directory", async () => {
        const outside = mkdtempSync(join(tmpdir(), "pi-media-linked-"));
        symlinkSync(outside, join(project, "link"));
        try {
            await assert.rejects(
                generateImage({ prompt: "x", path: "link/x.png" }, [{ data: [{ b64_json: pngB64 }] }]),
                /inside the working directory/,
            );
            // The check runs before the request, so a rejected path costs nothing.
            assert.equal(requests.length, 0);
        } finally {
            rmSync(join(project, "link"));
            rmSync(outside, { recursive: true, force: true });
        }
    });
});

describe("speech_generate", () => {
    const audio = Buffer.from([0x49, 0x44, 0x33]);

    function generateSpeech(params: any) {
        stubFetch(() => new Response(audio));
        return tools.speech_generate.execute("tool-1", params, undefined, undefined, context());
    }

    it.each(["null", "", "  "])("uses speech defaults and saves the audio for omitted options (%j)", async (value) => {
        setMedia({ generateSpeech: "inferhub/tts-1", outputDir: "out" });
        const result = await generateSpeech({ input: "hi", voice: value, format: value });
        const saved = result.details.paths[0];
        assert.match(saved, /^out\/audio-\d+-1-[0-9a-f]{8}\.mp3$/);
        assert.deepEqual(readFileSync(join(project, saved)), audio);
        assert.deepEqual(result.content, [{ type: "text", text: `Saved audio: ${saved}` }]);
        assert.deepEqual(JSON.parse(lastRequest().init.body), {
            model: "tts-1",
            input: "hi",
            voice: "alloy",
            response_format: "mp3",
        });
    });

    it("keeps explicit voice and format", async () => {
        setMedia({ generateSpeech: "inferhub/tts-1" });
        await generateSpeech({ input: "hi", voice: "nova", format: "flac" });
        assert.deepEqual(JSON.parse(lastRequest().init.body), {
            model: "tts-1",
            input: "hi",
            voice: "nova",
            response_format: "flac",
        });
    });

    it("writes to the given path", async () => {
        setMedia({ generateSpeech: "inferhub/tts-1" });
        const result = await generateSpeech({ input: "hi", path: "say/hello.wav" });
        assert.deepEqual(result.details.paths, ["say/hello.wav"]);
        assert.deepEqual(readFileSync(join(project, "say/hello.wav")), audio);
    });

    it("asks for media.generateSpeech when it is unset", async () => {
        setMedia({ generateImage: "inferhub/cb/gemini-3.0-pro-image" });
        await assert.rejects(generateSpeech({ input: "hi" }), /media\.generateSpeech/);
    });
});
