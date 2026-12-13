import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, AssistantMessageEvent, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
    createAssistantMessageEventStream,
    getSupportedThinkingLevels,
    isRetryableAssistantError,
} from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import {
    createAgentSessionFromServices,
    createAgentSessionServices,
    ModelRuntime,
    SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import extension from "../index.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-combos-agent-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

const cwds: string[] = [];

afterEach(() => {
    vi.useRealTimers();
});

afterAll(() => {
    for (const cwd of cwds) rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});

function model(provider: string, id: string, overrides: Partial<Model<"openai-completions">> = {}): Model<any> {
    return {
        id,
        name: id,
        provider,
        api: "openai-completions",
        baseUrl: "https://example.test",
        input: ["text"],
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 200000,
        maxTokens: 8000,
        ...overrides,
    };
}

function message(id: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
    return {
        role: "assistant",
        content: [{ type: "text", text: `${id} reply` }],
        api: "openai-completions",
        provider: "anthropic",
        model: id,
        usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason,
        errorMessage: stopReason === "error" ? "boom" : undefined,
        timestamp: Date.now(),
    };
}

function scripted(events: AssistantMessageEvent[]) {
    const stream = createAssistantMessageEventStream();
    for (const event of events) stream.push(event);
    stream.end();
    return stream;
}

const failed = (reason: "error" | "aborted" = "error"): AssistantMessageEvent => ({
    type: "error",
    reason,
    error: message(reason, reason),
});

/** An error before output whose provider already reported usage, like Anthropic after message_start. */
const failedWithUsage = (provider: string, id: string, input: number): AssistantMessageEvent => ({
    type: "error",
    reason: "error",
    error: {
        ...message(id, "error"),
        provider,
        usage: {
            input,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: input,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
    },
});

/** Exactly what pi-ai's anthropic provider pushes for a 429: one error event, no start. */
const rateLimited = (): AssistantMessageEvent => ({
    type: "error",
    reason: "error",
    error: {
        ...message("claude-opus-5-5", "error"),
        api: "anthropic-messages",
        provider: "anthropic",
        content: [],
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        errorMessage:
            '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}',
    },
});

const replied = (id: string): AssistantMessageEvent[] => [
    { type: "start", partial: message(id) },
    { type: "text_start", contentIndex: 0, partial: message(id) },
    { type: "done", reason: "stop", message: message(id) },
];

/** Writes project combos into a fresh cwd and runs session_start against a fake registry. */
function start(
    combos: Record<string, string[]>,
    models: Model<any>[],
    replies: Record<string, AssistantMessageEvent[] | Error>,
    options: { trusted?: boolean; hasUI?: boolean; settings?: string; branch?: any[]; model?: Model<any> } = {},
) {
    const cwd = mkdtempSync(join(tmpdir(), "pi-combos-cwd-"));
    cwds.push(cwd);
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(join(cwd, ".pi", "settings.json"), options.settings ?? JSON.stringify({ combos }));

    const providers = new Map<string, any>();
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const selected: Model<any>[] = [];
    const usage: any[] = [];
    const pi: any = {
        on: (event: string, handler: (event: any, ctx: any) => any) =>
            handlers.set(event, [...(handlers.get(event) ?? []), handler]),
        registerProvider: (name: string, config: any) => providers.set(name, config),
        setModel: async (entry: Model<any>) => void selected.push(entry),
        appendUsage: (record: any) => void usage.push(record),
    };
    const calls: Array<{ member: Model<any>; options: SimpleStreamOptions | undefined }> = [];
    const registry = {
        find: (provider: string, id: string) =>
            models.find((entry) => entry.provider === provider && entry.id === id) ??
            // A registered combo model is not in `models`, but session_start looks it up by id.
            (provider === PROVIDER ? { ...model(PROVIDER, id) } : undefined),
        streamSimple: (member: Model<any>, _context: unknown, options: SimpleStreamOptions | undefined) => {
            calls.push({ member, options });
            const reply = replies[member.id] ?? [failed()];
            if (reply instanceof Error) throw reply;
            return scripted(reply);
        },
    };

    const notifications: string[] = [];
    // The load-time registration reads the process cwd, as pi starts in the project.
    const previousCwd = process.cwd();
    process.chdir(cwd);
    try {
        extension(pi);
    } finally {
        process.chdir(previousCwd);
    }
    for (const handler of handlers.get("session_start") ?? []) {
        handler(
            {},
            {
                cwd,
                modelRegistry: registry,
                sessionManager: { getBranch: () => options.branch ?? [] },
                model: options.model,
                hasUI: options.hasUI ?? false,
                isProjectTrusted: () => options.trusted ?? true,
                ui: { notify: (text: string) => notifications.push(text) },
            },
        );
    }
    return { provider: providers.get("combo"), calls, notifications, models, selected, usage };
}

const PROVIDER = "combo";

const combo = (name: string) => ({ id: name }) as Model<any>;

/** Registers the load-time placeholder models of a fresh cwd, without session_start. */
function loadOnly(combos: Record<string, string[]>): any {
    const cwd = mkdtempSync(join(tmpdir(), "pi-combos-cwd-"));
    cwds.push(cwd);
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ combos }));

    const providers = new Map<string, any>();
    const pi: any = {
        on: () => {},
        registerProvider: (name: string, config: any) => providers.set(name, config),
    };
    const previousCwd = process.cwd();
    process.chdir(cwd);
    try {
        extension(pi);
    } finally {
        process.chdir(previousCwd);
    }
    // pi restores the session model before session_start, so the ids must exist here already.
    return providers.get(PROVIDER);
}

/** A reasoning member, with a thinkingLevelMap entry (or null) per level passed in. */
function reasoning(provider: string, id: string, levels: Record<string, string | null>): Model<any> {
    return model(provider, id, { reasoning: true, thinkingLevelMap: levels });
}

/** Runs the real pi startup with this package's extension on top of `sessionManager`. */
async function realSession(dir: string, sessionManager: SessionManager, reason: "startup" | "resume" = "startup") {
    const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
    const extensionPath = fileURLToPath(new URL("../index.ts", import.meta.url));
    const services = await createAgentSessionServices({
        cwd: dir,
        agentDir: dir,
        modelRuntime,
        resourceLoaderOptions: { additionalExtensionPaths: [extensionPath] },
    });
    // pi fills the auth snapshot in a background availability pass that the extension's provider
    // registration can invalidate; the resume restore below reads it, so settle it first.
    for (let tries = 0; tries < 5 && !modelRuntime.hasConfiguredAuth("anthropic"); tries++) {
        await modelRuntime.refresh({ allowNetwork: false });
    }
    const { session } = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent: { type: "session_start", reason },
        thinkingLevel: "high",
        noTools: "all",
    });
    return session;
}

/** Runs the real pi startup on the combo and checks the level survives session_start. */
async function assertThinkingLevel(dir: string): Promise<void> {
    const session = await realSession(dir, SessionManager.create(dir, join(dir, "sessions")));
    assert.equal(session.model?.provider, PROVIDER);
    assert.equal(session.thinkingLevel, "high", "before session_start");

    await session.bindExtensions({});
    assert.equal(session.thinkingLevel, "high", "after session_start");
    session.dispose();
}

/** A trusted project whose only combo is `smart`, started with a fake Anthropic key. */
async function comboProject(run: (dir: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "pi-combos-session-"));
    cwds.push(dir);
    mkdirSync(join(dir, "sessions"), { recursive: true });
    mkdirSync(join(dir, ".pi"));
    writeFileSync(
        join(dir, ".pi", "settings.json"),
        JSON.stringify({
            defaultProvider: "combo",
            defaultModel: "smart",
            defaultThinkingLevel: "high",
            combos: { smart: ["anthropic/claude-opus-4-7"] },
        }),
    );
    const previousKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "test-key";
    // The load-time registration of the extension reads the process cwd.
    const previousCwd = process.cwd();
    process.chdir(dir);
    try {
        await run(dir);
    } finally {
        process.chdir(previousCwd);
        if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = previousKey;
    }
}

async function send(
    provider: any,
    context: unknown,
    options?: SimpleStreamOptions,
): Promise<{ events: AssistantMessageEvent[]; result: AssistantMessage }> {
    const stream = provider.streamSimple(combo("smart"), context, options);
    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);
    return { events, result: await stream.result() };
}

describe("pi-combos", () => {
    it("registers combo ids at load time, before session_start", () => {
        const provider = loadOnly({ smart: ["anthropic/a"] });
        assert.deepEqual(
            provider.models.map((entry: { id: string }) => entry.id),
            ["smart"],
        );
    });

    it("falls back to the next member on an error before any output", async () => {
        const { provider, calls } = start(
            { smart: ["anthropic/flaky", "openai/ok"] },
            [model("anthropic", "flaky"), model("openai", "ok")],
            {
                flaky: [failed()],
                ok: [
                    { type: "start", partial: message("ok") },
                    { type: "text_start", contentIndex: 0, partial: message("ok") },
                    { type: "done", reason: "stop", message: message("ok") },
                ],
            },
        );
        assert.ok(provider, "combo provider registered");

        const { events, result } = await send(provider, {});
        assert.deepEqual(
            events.map((event) => event.type),
            ["start", "text_start", "done"],
        );
        assert.equal(result.model, "ok");
        assert.deepEqual(
            calls.map((call) => call.member.id),
            ["flaky", "ok"],
        );

        // The failed member cools down, so the next request starts with the healthy one.
        calls.length = 0;
        assert.equal((await send(provider, {})).result.model, "ok");
        assert.deepEqual(
            calls.map((call) => call.member.id),
            ["ok"],
        );
    });

    it("doubles the cooldown on each failure in a row", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const okReply: AssistantMessageEvent[] = [
            { type: "start", partial: message("ok") },
            { type: "text_start", contentIndex: 0, partial: message("ok") },
            { type: "done", reason: "stop", message: message("ok") },
        ];
        const { provider, calls } = start(
            { smart: ["anthropic/flaky", "openai/ok"] },
            [model("anthropic", "flaky"), model("openai", "ok")],
            { flaky: [failed()], ok: okReply },
        );
        const firstTried = async () => {
            calls.length = 0;
            await send(provider, {});
            return calls[0].member.id;
        };

        assert.equal(await firstTried(), "flaky"); // fails: 1 minute
        vi.advanceTimersByTime(61_000);
        assert.equal(await firstTried(), "flaky"); // fails again: 2 minutes
        vi.advanceTimersByTime(61_000);
        assert.equal(await firstTried(), "ok");
        vi.advanceTimersByTime(60_000);
        assert.equal(await firstTried(), "flaky");
    });

    it("does not fall back once a member has produced output", async () => {
        const { provider, calls } = start(
            { smart: ["anthropic/flaky", "openai/ok"] },
            [model("anthropic", "flaky"), model("openai", "ok")],
            {
                flaky: [
                    { type: "start", partial: message("flaky") },
                    { type: "text_start", contentIndex: 0, partial: message("flaky") },
                    failed(),
                ],
            },
        );
        assert.ok(provider, "combo provider registered");

        const { events, result } = await send(provider, {});
        assert.deepEqual(
            events.map((event) => event.type),
            ["start", "text_start", "error"],
        );
        assert.equal(result.stopReason, "error");
        assert.deepEqual(
            calls.map((call) => call.member.id),
            ["flaky"],
        );
    });

    it("falls back to a member whose model registers after session_start", async () => {
        // pi-inferhub publishes its catalog asynchronously, so the model can miss session_start.
        const { provider, calls, models } = start(
            { smart: ["anthropic/flaky", "inferhub/late"] },
            [model("anthropic", "flaky")],
            { flaky: [rateLimited()], late: replied("late") },
        );
        assert.ok(provider, "combo provider registered");
        models.push(model("inferhub", "late"));

        const { result } = await send(provider, {});
        assert.equal(result.model, "late");
        assert.deepEqual(
            calls.map((call) => call.member.id),
            ["flaky", "late"],
        );
    });

    it("keeps a combo registered when none of its members have registered yet", async () => {
        const { provider, calls, models } = start({ smart: ["inferhub/late"] }, [], { late: replied("late") });
        assert.deepEqual(
            provider.models.map((entry: { id: string }) => entry.id),
            ["smart"],
        );
        models.push(model("inferhub", "late"));

        const { result } = await send(provider, {});
        assert.equal(result.model, "late");
        assert.deepEqual(
            calls.map((call) => call.member.id),
            ["late"],
        );
    });

    it("falls back when a member streams a start and then an error", async () => {
        const { provider, calls } = start(
            { smart: ["anthropic/flaky", "openai/ok"] },
            [model("anthropic", "flaky"), model("openai", "ok")],
            { flaky: [{ type: "start", partial: message("flaky") }, failed()], ok: replied("ok") },
        );
        const { events, result } = await send(provider, {});
        // The failed member's start never reaches pi.
        assert.deepEqual(
            events.map((event) => event.type),
            ["start", "text_start", "done"],
        );
        assert.equal(result.model, "ok");
        assert.deepEqual(
            calls.map((call) => call.member.id),
            ["flaky", "ok"],
        );
    });

    it("keeps the cooldown of a member whose request is aborted", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const replies: Record<string, AssistantMessageEvent[]> = { flaky: [failed()], ok: replied("ok") };
        const { provider, calls } = start(
            { smart: ["anthropic/flaky", "openai/ok"] },
            [model("anthropic", "flaky"), model("openai", "ok")],
            replies,
        );
        const firstTried = async () => {
            calls.length = 0;
            await send(provider, {});
            return calls[0].member.id;
        };

        assert.equal(await firstTried(), "flaky"); // fails: 1 minute
        vi.advanceTimersByTime(61_000);
        // Esc during flaky's retry must not reset its backoff.
        replies.flaky = [failed("aborted")];
        assert.equal(await firstTried(), "flaky");
        vi.advanceTimersByTime(1_000);
        replies.flaky = [failed()];
        await send(provider, {}); // fails again: 2 minutes
        vi.advanceTimersByTime(61_000);
        assert.equal(await firstTried(), "ok");
    });

    it("warns about members that have not registered yet", () => {
        const { notifications } = start({ smart: ["inferhub/late"] }, [], {}, { hasUI: true });
        assert.deepEqual(notifications, ["Combos cannot find models yet: inferhub/late"]);
    });

    it("falls back when a member stream throws before output", async () => {
        const { provider, calls } = start(
            { smart: ["anthropic/flaky", "openai/ok"] },
            [model("anthropic", "flaky"), model("openai", "ok")],
            { flaky: new Error("socket hang up"), ok: replied("ok") },
        );
        assert.ok(provider, "combo provider registered");

        const { events, result } = await send(provider, {});
        assert.equal(result.model, "ok");
        assert.deepEqual(
            events.map((event) => event.type),
            ["start", "text_start", "done"],
        );
        assert.deepEqual(
            calls.map((call) => call.member.id),
            ["flaky", "ok"],
        );
    });

    it("propagates an abort without trying the next member", async () => {
        const { provider, calls } = start(
            { smart: ["anthropic/flaky", "openai/ok"] },
            [model("anthropic", "flaky"), model("openai", "ok")],
            {
                flaky: [failed("aborted")],
            },
        );
        assert.ok(provider, "combo provider registered");

        const { events, result } = await send(provider, {});
        assert.deepEqual(
            events.map((event) => event.type),
            ["error"],
        );
        assert.equal(result.stopReason, "aborted");
        assert.equal(calls.length, 1);
    });

    it("ends with the last error when every member fails before output", async () => {
        const { provider, calls } = start({ smart: ["anthropic/flaky"] }, [model("anthropic", "flaky")], {
            flaky: [failed()],
        });
        assert.ok(provider, "combo provider registered");

        const { events, result } = await send(provider, {});
        assert.deepEqual(
            events.map((event) => event.type),
            ["error"],
        );
        assert.equal(result.stopReason, "error");
        assert.deepEqual(
            calls.map((call) => call.member.id),
            ["flaky"],
        );
    });

    /** A combo whose Mistral member is on cooldown after a 402, so the next request tries opencode-go first. */
    async function mistralCooling(fallbackError: string) {
        const down = (provider: string, id: string, text: string): AssistantMessageEvent => ({
            type: "error",
            reason: "error",
            error: { ...message(id, "error"), provider, errorMessage: text },
        });
        const mistral = "deepseek-v4-1-flash-1017";
        const opencode = "deepseek-v4.1-flash";
        const budget =
            'Mistral API error (402): {"object":"error","message":"Vibe budget exhausted.","type":"billing_vibe_budget_exhausted"}';
        const replies: Record<string, AssistantMessageEvent[]> = {
            [mistral]: [down("mistral", mistral, budget)],
            [opencode]: replied(opencode),
        };
        const { provider } = start(
            { smart: [`mistral/${mistral}`, `opencode-go/${opencode}`] },
            [model("mistral", mistral), model("opencode-go", opencode)],
            replies,
        );
        assert.ok(provider, "combo provider registered");
        assert.equal((await send(provider, {})).result.stopReason, "stop");
        replies[opencode] = [down("opencode-go", opencode, fallbackError)];
        return send(provider, {});
    }

    it("surfaces a throttled member alone, so pi retries the turn", async () => {
        const { result } = await mistralCooling("429 Too Many Requests");
        assert.equal(result.errorMessage, "429 Too Many Requests");
        assert.equal(result.provider, "opencode-go");
        assert.equal(isRetryableAssistantError(result), true);
    });

    it("names every failed member when none of the errors is retryable", async () => {
        const { result } = await mistralCooling("GoUsageLimitError: Monthly usage limit reached");
        assert.equal(
            result.errorMessage,
            'All members failed: opencode-go/deepseek-v4.1-flash: GoUsageLimitError: Monthly usage limit reached; mistral/deepseek-v4-1-flash-1017: Mistral API error (402): {"object":"error","message":"Vibe budget exhausted.","type":"billing_vibe_budget_exhausted"}',
        );
        assert.equal(isRetryableAssistantError(result), false);
    });

    it("strips the combo provider credentials before forwarding to a member", async () => {
        const signal = new AbortController().signal;
        const { provider, calls } = start({ smart: ["openai/ok"] }, [model("openai", "ok")], {
            ok: [{ type: "done", reason: "stop", message: message("ok") }],
        });
        assert.ok(provider, "combo provider registered");

        await send(
            provider,
            {},
            {
                apiKey: "combo-key",
                headers: { authorization: "Bearer combo" },
                env: { SECRET: "1" },
                maxTokens: 100,
                signal,
            },
        );
        assert.equal(calls.length, 1);
        assert.deepEqual(Object.keys(calls[0].options ?? {}).sort(), ["maxTokens", "signal"]);
        assert.equal(calls[0].options?.signal, signal);
    });

    it("uses the strictest member metadata", () => {
        const { provider } = start(
            { smart: ["anthropic/a", "openai/b"] },
            [
                model("anthropic", "a", { contextWindow: 200000, maxTokens: 8000, input: ["text", "image"] }),
                model("openai", "b", { contextWindow: 100000, maxTokens: 4000, input: ["text"], reasoning: true }),
            ],
            {},
        );
        assert.ok(provider, "combo provider registered");

        const [registered] = provider.models;
        assert.equal(registered.id, "smart");
        assert.equal(registered.contextWindow, 100000);
        assert.equal(registered.maxTokens, 4000);
        assert.deepEqual(registered.input, ["text"]);
        assert.equal(registered.reasoning, true);
        // Ranked below real models, so fuzzy search prefers a member over the combo.
        assert.equal(registered.rank, 1);
    });

    it("keeps the thinking level of a reasoning combo at load time", () => {
        const provider = loadOnly({ smart: ["anthropic/a"] });
        const [pending] = provider.models as ProviderModelConfig[];
        assert.ok(getSupportedThinkingLevels(pending as any).includes("high"));
        assert.ok(getSupportedThinkingLevels(pending as any).includes("max"));
        assert.equal(pending.rank, 1);
    });

    it("records a dropped member's usage, but not the forwarded final error's", async () => {
        const dropped = start(
            { smart: ["anthropic/flaky", "openai/ok"] },
            [model("anthropic", "flaky"), model("openai", "ok")],
            { flaky: [failedWithUsage("anthropic", "flaky", 10)], ok: replied("ok") },
        );
        assert.ok(dropped.provider, "combo provider registered");
        assert.equal((await send(dropped.provider, {})).result.model, "ok");
        assert.deepEqual(dropped.usage, [
            {
                kind: "combo",
                provider: "anthropic",
                model: "flaky",
                usage: {
                    input: 10,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 10,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
            },
        ]);

        // Every member fails: the last error is forwarded as the message pi records, so only the
        // dropped first member is appended; appending both would count the final error twice.
        const allFailed = start(
            { smart: ["anthropic/flaky", "openai/down"] },
            [model("anthropic", "flaky"), model("openai", "down")],
            {
                flaky: [failedWithUsage("anthropic", "flaky", 10)],
                down: [failedWithUsage("openai", "down", 20)],
            },
        );
        assert.ok(allFailed.provider, "combo provider registered");
        assert.equal((await send(allFailed.provider, {})).result.stopReason, "error");
        assert.deepEqual(
            allFailed.usage.map(({ provider, model, kind }: any) => [provider, model, kind]),
            [["anthropic", "flaky", "combo"]],
        );
    });

    it("records nothing for a dropped member that reported no usage", async () => {
        const { provider, usage } = start(
            { smart: ["anthropic/flaky", "openai/ok"] },
            [model("anthropic", "flaky"), model("openai", "ok")],
            { flaky: [rateLimited()], ok: replied("ok") },
        );
        assert.ok(provider, "combo provider registered");
        assert.equal((await send(provider, {})).result.model, "ok");
        assert.deepEqual(usage, []);
    });

    it("keeps high, and max only when a member supports it", () => {
        const { provider } = start(
            { smart: ["anthropic/a", "openai/b"] },
            [reasoning("anthropic", "a", {}), reasoning("openai", "b", { xhigh: "xhigh" })],
            {},
        );
        const [registered] = provider.models as ProviderModelConfig[];
        assert.deepEqual(getSupportedThinkingLevels(registered as any), [
            "off",
            "minimal",
            "low",
            "medium",
            "high",
            "xhigh",
        ]);
    });

    it("starts a real session on the combo at the configured thinking level", async () => {
        await comboProject(assertThinkingLevel);
    });

    it("restores the combo a resumed session selected, not the member that answered", async () => {
        await comboProject(async (dir) => {
            const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
            sessionManager.appendModelChange(PROVIDER, "smart");
            // The combo forwards the member's events, so the response names the member.
            sessionManager.appendMessage(message("claude-opus-4-7"));

            const session = await realSession(dir, sessionManager, "resume");
            await session.bindExtensions({});
            assert.equal(session.model?.provider, PROVIDER);
            assert.equal(session.model?.id, "smart");
            session.dispose();
        });
    });

    it("keeps an explicitly chosen model over the combo a resumed transcript selected", () => {
        const branch = [
            { type: "model_change", provider: PROVIDER, modelId: "smart" },
            { type: "message", message: message("claude-opus-4-7") },
        ];
        const models = [model("anthropic", "claude-opus-4-7")];
        const run = (current: Model<any>) =>
            start({ smart: ["anthropic/claude-opus-4-7"] }, models, {}, { branch, model: current }).selected;

        // pi applies --model before session_start, so the combo must not replace it.
        assert.deepEqual(run(model("anthropic", "claude-sonnet-4-5")), []);
        // The response names the member, so restoring the transcript still selects the combo.
        assert.deepEqual(
            run(model("anthropic", "claude-opus-4-7")).map((entry) => entry.id),
            ["smart"],
        );
    });

    it("keeps a model the user picked after the combo", async () => {
        await comboProject(async (dir) => {
            const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
            sessionManager.appendModelChange(PROVIDER, "smart");
            sessionManager.appendMessage(message("claude-opus-4-7"));
            sessionManager.appendModelChange("anthropic", "claude-opus-4-7");

            const session = await realSession(dir, sessionManager, "resume");
            await session.bindExtensions({});
            assert.equal(session.model?.provider, "anthropic");
            session.dispose();
        });
    });

    it("leaves a session that already restores the combo without a new model_change", async () => {
        await comboProject(async (dir) => {
            const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
            sessionManager.appendMessage(message("claude-opus-4-7"));
            // The combo change last: pi restores it without help, so nothing is recorded again.
            sessionManager.appendModelChange(PROVIDER, "smart");
            const changes = () => sessionManager.getBranch().filter((entry) => entry.type === "model_change").length;
            const recorded = changes();

            const session = await realSession(dir, sessionManager, "resume");
            await session.bindExtensions({});
            assert.equal(session.model?.provider, PROVIDER);
            assert.equal(changes(), recorded);
            session.dispose();
        });
    });

    it("keeps a combo of an untrusted project without its members", () => {
        const { provider, calls } = start(
            { smart: ["anthropic/a"] },
            [model("anthropic", "a")],
            {},
            { trusted: false },
        );
        assert.deepEqual(
            provider.models.map((entry: { id: string }) => entry.id),
            ["smart"],
        );
        // The refs are ignored, so the request fails on the combo.
        assert.throws(() => provider.streamSimple(combo("smart"), {}), /no known models/);
        assert.equal(calls.length, 0);
    });

    it("warns about a settings file that does not parse", () => {
        const { notifications } = start({}, [], {}, { trusted: true, hasUI: true, settings: "{ nope" });
        assert.equal(notifications.length, 1);
        assert.match(notifications[0], /Combos ignore invalid JSON in .*\.pi[/\\]settings\.json/);
    });
});
