import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { AssistantMessageEvent, FetchFunction, Model } from "@earendil-works/pi-ai";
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
        assert.equal(request.headers["user-agent"], "mistral-client-python/Mistral-Vibe/3.2.0");
        assert.equal(request.headers["accept"], "text/event-stream");
        const meta = metadata(request);
        assert.equal(request.headers["x-affinity"], meta["session_id"]);
        assert.equal(meta["call_type"], "main_call");
        assert.equal(meta["call_source"], "vibe_code");
        assert.equal(meta["client_name"], "vibe_rs");
        assert.equal(meta["client_version"], "3.2.0");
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
