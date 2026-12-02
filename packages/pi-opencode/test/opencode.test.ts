import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { AssistantMessageEvent, FetchFunction, Model } from "@earendil-works/pi-ai";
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
