import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type {
    AssistantMessageEvent,
    FetchFunction,
    Model,
    ModelsStoreEntry,
    RefreshModelsContext,
} from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import extension from "../index.ts";

type Request = { url: string; headers: Record<string, string>; body: Record<string, unknown> };
type Message = Record<string, unknown>;

const model: Model<"mistral-conversations"> = {
    id: "deepseek-v4-1-flash-1017",
    name: "DeepSeek",
    api: "mistral-conversations",
    provider: "mistral",
    baseUrl: "https://api.mistral.ai",
    reasoning: true,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 8000,
    cost: { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
} as any;

function loadExtension(): ProviderConfig {
    const providers: Record<string, ProviderConfig> = {};
    extension({ registerProvider: (name: string, config: ProviderConfig) => void (providers[name] = config) } as any);
    return providers["mistral"]!;
}

const chunk = (delta: Record<string, unknown>): string =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
const finish = `data: ${JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
})}\n\n`;
const done = "data: [DONE]\n\n";
const plain =
    chunk({ role: "assistant", content: "" }) + chunk({ content: "Hel" }) + chunk({ content: "lo" }) + finish + done;

type Outcome = { text: string; stopReason: string; input: number };

/** Streams `sse` through the registered provider as if Mistral sent it. */
async function run(
    config: ProviderConfig,
    sse: string,
    options: { messages?: Message[]; sessionId?: string; onPayload?: boolean } = {},
): Promise<{ outcome: Outcome; request: Request }> {
    const request: Request = { url: "", headers: {}, body: {} };
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        request.url = String(input);
        request.headers = Object.fromEntries(new Headers(init?.headers).entries());
        request.body = JSON.parse(String(init?.body));
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as FetchFunction;

    const messages: Message[] = options.messages ?? [{ role: "user", content: "hi", timestamp: 1 }];
    const events: AssistantMessageEvent[] = [];
    const stream = config.streamSimple!(model, { systemPrompt: "", messages, tools: [] } as any, {
        apiKey: "key",
        sessionId: options.sessionId ?? "pi-session",
        headers: { accept: "text/event-stream", "User-Agent": "pi" },
        onPayload: options.onPayload
            ? async (payload, requestModel) => ({ ...(payload as object), tagged: requestModel.id })
            : undefined,
        fetch,
    });
    for await (const event of stream) events.push(event);
    const last = events.at(-1)!;
    assert.equal(last.type, "done", JSON.stringify(last));
    const outcome: Outcome = {
        text: last.message.content
            .filter((part): part is { type: "text"; text: string } => part.type === "text")
            .map((part) => part.text)
            .join(""),
        stopReason: last.message.stopReason,
        input: last.message.usage.input,
    };
    return { outcome, request };
}

function metadata(request: Request): Record<string, string> {
    return request.body["metadata"] as Record<string, string>;
}

describe("provider override", () => {
    it("replaces the built-in mistral stream on the conversations api", () => {
        const config = loadExtension();
        assert.equal(config.api, "mistral-conversations");
        assert.equal(typeof config.streamSimple, "function");
    });

    it("sends Vibe's headers and request metadata", async () => {
        const { outcome, request } = await run(loadExtension(), plain);
        assert.equal(request.url, "https://api.mistral.ai/v1/chat/completions");
        assert.equal(request.headers["user-agent"], "mistral-client-python/Mistral-Vibe/3.2.4");
        assert.equal(request.headers["accept"], "text/event-stream");
        const meta = metadata(request);
        assert.equal(request.headers["x-affinity"], meta["session_id"]);
        assert.equal(meta["call_type"], "main_call");
        assert.equal(meta["call_source"], "vibe_code");
        assert.equal(meta["client_name"], "vibe_rs");
        assert.equal(meta["client_version"], "3.2.4");
        assert.ok(meta["message_id"]);
        assert.ok(meta["os_version"]);
        assert.equal(meta["terminal_emulator"], process.env.TERM_PROGRAM?.toLowerCase() ?? "unknown");
        assert.deepEqual(outcome, { text: "Hello", stopReason: "stop", input: 3 });
    });

    it("runs pi's payload hook first and keeps its result", async () => {
        const { request } = await run(loadExtension(), plain, { onPayload: true });
        assert.equal(request.body["tagged"], model.id);
        assert.equal(metadata(request)["call_source"], "vibe_code");
    });

    it("keeps one affinity per pi session", async () => {
        const config = loadExtension();
        const first = await run(config, plain, { sessionId: "a" });
        const again = await run(config, plain, { sessionId: "a" });
        const other = await run(config, plain, { sessionId: "b" });
        assert.equal(first.request.headers["x-affinity"], again.request.headers["x-affinity"]);
        assert.notEqual(first.request.headers["x-affinity"], other.request.headers["x-affinity"]);
        assert.equal(first.request.headers["x-affinity"], metadata(first.request)["session_id"]);
    });
});

const catalog = {
    data: [
        {
            // GLM-5.4 shipped in pi-ai's built-in mistral catalog, so the fixture uses a newer id.
            id: "zai-glm-5-5",
            name: "GLM-5.5",
            aliases: ["glm-5-5"],
            max_context_length: 1000000,
            capabilities: { completion_chat: true, reasoning: true, vision: true },
        },
        {
            id: "glm-5-5",
            name: null,
            aliases: [],
            max_context_length: 1000000,
            capabilities: { completion_chat: true, reasoning: true },
        },
        {
            // Mistral lists this pair as aliases of each other; the first id is kept.
            id: "mistral-5-flash",
            name: "Mistral 5 Flash",
            aliases: ["mistral-5-0-flash"],
            max_context_length: 1000000,
            capabilities: { completion_chat: true, reasoning: true, vision: true },
        },
        {
            id: "mistral-5-0-flash",
            name: null,
            aliases: ["mistral-5-flash"],
            max_context_length: 1000000,
            capabilities: { completion_chat: true, reasoning: true, vision: true },
        },
        {
            id: "mistral-embed",
            name: "Embed",
            aliases: [],
            max_context_length: 8192,
            capabilities: { completion_chat: false, vision: true },
        },
        {
            id: "mistral-large-latest",
            name: "Large",
            aliases: [],
            max_context_length: 128000,
            capabilities: { completion_chat: true },
        },
    ],
};

/** Replaces `fetch` with one that answers `status` + `body` and records the calls. */
function stubFetch(status: number, body: unknown): { url: string; authorization: string | null }[] {
    const calls: { url: string; authorization: string | null }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify(body), { status });
    }) as FetchFunction;
    return calls;
}

function refreshContext(overrides: Partial<RefreshModelsContext> = {}): {
    context: RefreshModelsContext;
    published: ModelsStoreEntry[];
} {
    const published: ModelsStoreEntry[] = [];
    const context: RefreshModelsContext = {
        allowNetwork: true,
        signal: new AbortController().signal,
        credential: { type: "api_key", key: "secret" },
        publish: async (publication) => {
            if (publication.persist) published.push(publication.persist);
            return true;
        },
        ...overrides,
    };
    return { context, published };
}

describe("model discovery", () => {
    const builtin = getBuiltinModels("mistral");
    const savedFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = savedFetch;
    });

    it("adds chat models the catalog lacks after the built-in ones and persists the list", async () => {
        const calls = stubFetch(200, catalog);
        const { context, published } = refreshContext();
        const models = await loadExtension().refreshModels!(context);
        assert.deepEqual(models.slice(0, builtin.length), builtin);
        assert.deepEqual(models.slice(builtin.length), [
            {
                id: "zai-glm-5-5",
                name: "GLM-5.5",
                api: "mistral-conversations",
                provider: "mistral",
                baseUrl: "https://api.mistral.ai",
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                reasoning: true,
                thinkingLevelMap: { off: "none", low: "low", high: "high", max: "max" },
                contextWindow: 1000000,
                maxTokens: 131072,
            },
            {
                id: "mistral-5-flash",
                name: "Mistral 5 Flash",
                api: "mistral-conversations",
                provider: "mistral",
                baseUrl: "https://api.mistral.ai",
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                reasoning: true,
                thinkingLevelMap: { off: "none", low: "low", high: "high", max: "max" },
                contextWindow: 1000000,
                maxTokens: 131072,
            },
        ]);
        assert.deepEqual(calls, [{ url: "https://api.mistral.ai/v1/models", authorization: "Bearer secret" }]);
        assert.equal(published.length, 1);
        assert.equal(published[0]!.models.length, models.length);
        assert.equal(typeof published[0]!.checkedAt, "number");
    });

    it("restores the persisted list without touching the network", async () => {
        const calls = stubFetch(200, catalog);
        const { context } = refreshContext({
            allowNetwork: false,
            stored: { models: [{ ...model, id: "zai-glm-5-5" }] },
        });
        const models = await loadExtension().refreshModels!(context);
        assert.deepEqual(
            models.map((entry) => entry.id),
            ["zai-glm-5-5"],
        );
        assert.equal(calls.length, 0);
    });

    it("falls back to the built-in catalog offline when nothing was persisted", async () => {
        const calls = stubFetch(200, catalog);
        const { context } = refreshContext({ allowNetwork: false });
        assert.deepEqual(await loadExtension().refreshModels!(context), builtin);
        assert.equal(calls.length, 0);
    });

    it("throws when the list cannot be fetched, so pi keeps the previous models", async () => {
        stubFetch(500, {});
        const { context } = refreshContext();
        await assert.rejects(loadExtension().refreshModels!(context), /Mistral model list failed: 500/);
    });

    it("throws on a malformed list, so pi keeps the previous models", async () => {
        stubFetch(200, {});
        const { context } = refreshContext();
        await assert.rejects(loadExtension().refreshModels!(context), /no data array/);
    });

    it("skips cards missing an id or a context length", async () => {
        stubFetch(200, {
            data: [
                { name: "No id", max_context_length: 1000, capabilities: { completion_chat: true } },
                { id: "no-context", name: "No context", capabilities: { completion_chat: true } },
                {
                    id: "usable-unknown",
                    name: "Usable",
                    max_context_length: 2000,
                    capabilities: { completion_chat: true },
                },
            ],
        });
        const { context } = refreshContext();
        const models = await loadExtension().refreshModels!(context);
        assert.deepEqual(
            models.slice(builtin.length).map((entry) => entry.id),
            ["usable-unknown"],
        );
    });

    it("sends no Authorization header without a key", async () => {
        const calls = stubFetch(200, catalog);
        const { context } = refreshContext({ credential: undefined });
        await loadExtension().refreshModels!(context);
        assert.deepEqual(calls, [{ url: "https://api.mistral.ai/v1/models", authorization: null }]);
    });
});
