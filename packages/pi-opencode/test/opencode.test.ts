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

const SESSION_ID = /^ses_[0-9A-Za-z]{26}$/;
const REQUEST_ID = /^msg_[0-9A-Za-z]{26}$/;
const GATE_NAMES = ["bash", "edit", "glob", "grep", "read"];
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const PAID_COST = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };

const model = (id: string, cost = ZERO_COST, provider = "opencode"): Model<"openai-completions"> =>
    ({
        id,
        name: id,
        api: "openai-completions",
        provider,
        baseUrl: "https://opencode.ai/inference/openai/v1",
        reasoning: true,
        input: ["text"],
        contextWindow: 1048576,
        maxTokens: 131072,
        cost,
    }) as any;

function loadExtension(): ProviderConfig {
    const providers: Record<string, ProviderConfig> = {};
    extension({ registerProvider: (name: string, config: ProviderConfig) => void (providers[name] = config) } as any);
    return providers["opencode"]!;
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

type RunOptions = {
    current?: Model<"openai-completions">;
    tools?: string[];
    sessionId?: string;
    headers?: Record<string, string>;
    onPayload?: boolean;
};

/** Streams `sse` through the registered provider as if Zen sent it. */
async function run(config: ProviderConfig, options: RunOptions = {}): Promise<{ outcome: Outcome; request: Request }> {
    const request: Request = { url: "", headers: {}, body: {} };
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        request.url = String(input);
        request.headers = Object.fromEntries(new Headers(init?.headers).entries());
        request.body = JSON.parse(String(init?.body));
        return new Response(plain, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as FetchFunction;

    const tools = (options.tools ?? []).map((name) => ({
        name,
        description: name,
        parameters: { type: "object", properties: {} },
    }));
    const messages = [
        { role: "system", content: "", timestamp: 0, ...(tools.length > 0 && { toolsAdded: tools }) },
        { role: "user", content: "hi", timestamp: 1 },
    ];

    const events: AssistantMessageEvent[] = [];
    const stream = config.streamSimple!(options.current ?? model("beam-free"), { messages } as any, {
        apiKey: "key",
        sessionId: options.sessionId ?? "pi-session",
        headers: {
            accept: "text/event-stream",
            "x-opencode-client": "pi",
            "User-Agent": "pi/1.5.2 (linux; node/v26.13.1; x64)",
            ...options.headers,
        },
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

const toolNames = (request: Request): string[] =>
    ((request.body["tools"] ?? []) as Array<{ function: { name: string } }>).map((tool) => tool.function.name);

describe("provider override", () => {
    it("replaces the built-in opencode stream on the openai-completions api", () => {
        const config = loadExtension();
        assert.equal(config.api, "openai-completions");
        assert.equal(typeof config.streamSimple, "function");
    });

    it("sends the CLI headers for a free model", async () => {
        const { outcome, request } = await run(loadExtension());

        assert.equal(request.url, "https://opencode.ai/inference/openai/v1/chat/completions");
        assert.equal(request.headers["user-agent"], "opencode/1.19.0");
        assert.equal(request.headers["x-opencode-client"], "cli");
        assert.equal(request.headers["x-opencode-project"], "global");
        assert.match(request.headers["x-opencode-session"]!, SESSION_ID);
        assert.match(request.headers["x-opencode-request"]!, REQUEST_ID);
        assert.equal(request.headers["accept"], "text/event-stream");
        assert.deepEqual(outcome, { text: "Hello", stopReason: "stop", input: 3 });
    });

    it("recognizes every zero-cost model", async () => {
        for (const id of ["big-pickle", "deepseek-v4.1-flash-free", "beam-free"]) {
            const { request } = await run(loadExtension(), { current: model(id) });
            assert.equal(request.headers["x-opencode-client"], "cli", id);
        }
    });

    it("keeps one session per pi session and rotates the request id", async () => {
        const config = loadExtension();
        const first = await run(config, { sessionId: "a" });
        const again = await run(config, { sessionId: "a" });
        const other = await run(config, { sessionId: "b" });

        assert.equal(first.request.headers["x-opencode-session"], again.request.headers["x-opencode-session"]);
        assert.notEqual(first.request.headers["x-opencode-session"], other.request.headers["x-opencode-session"]);
        assert.notEqual(first.request.headers["x-opencode-request"], again.request.headers["x-opencode-request"]);
    });

    it("leaves paid models and other providers alone", async () => {
        const paid = [model("claude-sonnet-5", PAID_COST), model("beam-free", ZERO_COST, "other")];
        for (const current of paid) {
            const { request } = await run(loadExtension(), { current, tools: ["todo"] });

            assert.equal(request.headers["user-agent"], "pi/1.5.2 (linux; node/v26.13.1; x64)", current.provider);
            assert.equal(request.headers["x-opencode-client"], "pi", current.provider);
            assert.equal(request.headers["x-opencode-session"], undefined, current.provider);
            assert.deepEqual(toolNames(request), ["todo"], current.provider);
        }
    });

    it("replaces an existing user-agent case-insensitively", async () => {
        const { request } = await run(loadExtension(), { headers: { "user-agent": "stale" } });

        assert.equal(request.headers["user-agent"], "opencode/1.19.0");
    });

    it("runs pi's payload hook first and keeps its result", async () => {
        const { request } = await run(loadExtension(), { onPayload: true });

        assert.equal(request.body["tagged"], "beam-free");
        assert.deepEqual(toolNames(request), GATE_NAMES);
    });
});

describe("free-tier tool declarations", () => {
    it("declares the gate tools on a request without tools", async () => {
        const { request } = await run(loadExtension());

        assert.deepEqual(toolNames(request), GATE_NAMES);
        assert.equal(request.body["tool_choice"], "none");
        assert.equal(request.body["model"], "beam-free");
    });

    it("leaves a request that already declares them unchanged", async () => {
        const { request } = await run(loadExtension(), { tools: GATE_NAMES });

        assert.deepEqual(toolNames(request), GATE_NAMES);
        assert.equal("tool_choice" in request.body, false);
    });

    it("adds only the missing gate tools to a request that has tools", async () => {
        const { request } = await run(loadExtension(), { tools: ["read", "bash", "todo"] });

        assert.deepEqual(toolNames(request), ["read", "bash", "todo", "edit", "glob", "grep"]);
        assert.equal("tool_choice" in request.body, false);
    });

    it("leaves a paid model's tools untouched", async () => {
        const { request } = await run(loadExtension(), { current: model("claude-sonnet-5", PAID_COST) });

        assert.equal(request.body["tools"], undefined);
        assert.equal("tool_choice" in request.body, false);
    });
});

const price = (input: number, output: number) => ({
    text: { input: { price: input, cache: { read: input / 10 } }, output: { price: output } },
});
const catalog = {
    object: "list",
    data: [
        {
            id: "claude-opus-6",
            name: "Claude Opus 6",
            type: "chat",
            recommended_api: "messages",
            modalities: { input: ["text", "image/png"] },
            capabilities: { reasoning: { supported: true } },
            limit: { context: 1000000, output: 128000 },
            cost: price(5, 25),
        },
        {
            id: "kimi-k4",
            type: "chat",
            recommended_api: "chat-completions",
            limit: { context: 262144 },
        },
        { id: "gemini-5", type: "chat", recommended_api: "gemini", limit: { context: 1000000, output: 65536 } },
        { id: "voyage-5", type: "embedding", recommended_api: "embeddings", limit: { context: 32000 } },
        { id: "degraded", object: "model", created: 1, owned_by: "opencode" },
        { id: "big-pickle", type: "chat", recommended_api: "chat-completions", limit: { context: 200000 } },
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
    const builtin = getBuiltinModels("opencode");
    const savedFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = savedFetch;
    });

    it("adds chat models the catalog lacks on their sibling's api and endpoint, and persists the list", async () => {
        const calls = stubFetch(200, catalog);
        const { context, published } = refreshContext();
        const models = await loadExtension().refreshModels!(context);
        const sibling = (api: string) => builtin.find((entry) => entry.api === api)!.baseUrl;

        assert.deepEqual(models.slice(0, builtin.length), builtin);
        assert.deepEqual(models.slice(builtin.length), [
            {
                id: "claude-opus-6",
                name: "Claude Opus 6",
                api: "anthropic-messages",
                provider: "opencode",
                baseUrl: sibling("anthropic-messages"),
                input: ["text", "image"],
                cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 },
                reasoning: true,
                contextWindow: 1000000,
                maxTokens: 128000,
            },
            {
                id: "kimi-k4",
                name: "kimi-k4",
                api: "openai-completions",
                provider: "opencode",
                baseUrl: sibling("openai-completions"),
                input: ["text"],
                cost: ZERO_COST,
                reasoning: false,
                contextWindow: 262144,
                maxTokens: 262144,
            },
        ]);
        assert.deepEqual(calls, [{ url: "https://opencode.ai/inference/v1/models", authorization: "Bearer secret" }]);
        assert.equal(published.length, 1);
        assert.equal(published[0]!.models.length, models.length);
    });

    it("lists the public models without a key", async () => {
        const calls = stubFetch(200, catalog);
        const { context } = refreshContext({ credential: undefined });
        await loadExtension().refreshModels!(context);
        assert.equal(calls[0]!.authorization, null);
    });

    it("restores the persisted list, or the built-in catalog, without touching the network", async () => {
        const calls = stubFetch(200, catalog);
        const stored = refreshContext({ allowNetwork: false, stored: { models: [model("kimi-k4")] } });
        const models = await loadExtension().refreshModels!(stored.context);
        assert.deepEqual(
            models.map((entry) => entry.id),
            ["kimi-k4"],
        );
        assert.deepEqual(
            await loadExtension().refreshModels!(refreshContext({ allowNetwork: false }).context),
            builtin,
        );
        assert.equal(calls.length, 0);
    });

    it("throws on a failed or malformed list, so pi keeps the previous models", async () => {
        stubFetch(500, {});
        await assert.rejects(
            loadExtension().refreshModels!(refreshContext().context),
            /OpenCode model list failed: 500/,
        );
        stubFetch(200, {});
        await assert.rejects(loadExtension().refreshModels!(refreshContext().context), /no data array/);
    });
});
