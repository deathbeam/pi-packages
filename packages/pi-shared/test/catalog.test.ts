import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import {
    catalogRefresh,
    fetchModelList,
    OPENAI_COMPAT,
    payloadHook,
    perSession,
    providerPersist,
} from "../src/catalog.ts";

type Model = { id: string; provider?: string };

function refresh(options: { models?: Model[]; fallback?: Model[]; persist?: (models: Model[]) => Model[] } = {}) {
    const fetched: { apiKey: string | undefined; signal: AbortSignal }[] = [];
    const publisher = catalogRefresh<Model>({
        fallback: () => options.fallback ?? [],
        fetch: async (apiKey, signal) => {
            fetched.push({ apiKey, signal });
            return options.models ?? [];
        },
        persist: options.persist,
    });
    return { fetched, publisher };
}

function context(overrides: Record<string, unknown> = {}) {
    const published: any[] = [];
    const controller = new AbortController();
    return {
        published,
        controller,
        context: {
            allowNetwork: true,
            signal: controller.signal,
            publish: async (publication: any) => {
                published.push(publication);
                return true;
            },
            ...overrides,
        } as any,
    };
}

describe("catalogRefresh", () => {
    it("returns pi's persisted catalog offline, without the provider pi stored on each model", async () => {
        const { fetched, publisher } = refresh({ models: [{ id: "new" }] });
        const { context: ctx, published } = context({
            allowNetwork: false,
            stored: { models: [{ id: "cached", provider: "vendor" }] },
        });

        assert.deepEqual(await publisher(ctx), [{ id: "cached" }]);
        assert.equal(fetched.length, 0, "an offline refresh fetched");
        assert.equal(published.length, 0, "an offline refresh published");
    });

    it("falls back to the models this process already knows when nothing was stored", async () => {
        const { publisher } = refresh({ fallback: [{ id: "builtin" }] });
        const { context: ctx } = context({ allowNetwork: false });

        assert.deepEqual(await publisher(ctx), [{ id: "builtin" }]);
    });

    it("publishes nothing when the fetch returns undefined, e.g. a provider without an api key", async () => {
        const publisher = catalogRefresh<Model>({
            fallback: () => [{ id: "builtin" }],
            fetch: async (apiKey) => (apiKey ? [{ id: "new" }] : undefined),
        });
        const { context: ctx, published } = context({ credential: { type: "api_key", key: "" } });

        assert.deepEqual(await publisher(ctx), [{ id: "builtin" }]);
        assert.equal(published.length, 0, "a skipped refresh published");
    });

    it("prefers an empty stored catalog over the fallback only when the fallback has models", async () => {
        const { publisher } = refresh({ fallback: [{ id: "builtin" }] });
        const { context: ctx } = context({ allowNetwork: false, stored: { models: [] } });

        assert.deepEqual(await publisher(ctx), [{ id: "builtin" }]);
    });

    it("stays offline when the signal is already aborted", async () => {
        const { fetched, publisher } = refresh({ models: [{ id: "new" }] });
        const { context: ctx, controller } = context();
        controller.abort();

        assert.deepEqual(await publisher(ctx), []);
        assert.equal(fetched.length, 0, "an aborted refresh fetched");
    });

    it("fetches with the configured api key and publishes what it got", async () => {
        const { fetched, publisher } = refresh({ models: [{ id: "new" }] });
        const { context: ctx, published } = context({ credential: { type: "api_key", key: "secret" } });

        assert.deepEqual(await publisher(ctx), [{ id: "new" }]);
        assert.equal(fetched[0]!.apiKey, "secret");
        assert.equal(fetched[0]!.signal, ctx.signal);
        assert.equal(published.length, 1);
        assert.deepEqual(published[0].persist.models, [{ id: "new" }]);
        assert.equal(typeof published[0].persist.checkedAt, "number");
    });

    it("fetches without a key when the credential is not an api key", async () => {
        const { fetched, publisher } = refresh({ models: [{ id: "new" }] });
        const { context: ctx } = context({ credential: { type: "oauth" } });

        await publisher(ctx);
        assert.equal(fetched[0]!.apiKey, undefined);
    });

    it("persists what the persist option shapes", async () => {
        const { publisher } = refresh({
            models: [{ id: "new" }],
            persist: (models) => models.map((model) => ({ ...model, provider: "vendor" })),
        });
        const { context: ctx, published } = context({ credential: { type: "api_key", key: "secret" } });

        assert.deepEqual(await publisher(ctx), [{ id: "new" }], "the shaped models must not replace the returned ones");
        assert.deepEqual(published[0].persist.models, [{ id: "new", provider: "vendor" }]);
    });

    it("waits for the publication before it returns", async () => {
        const order: string[] = [];
        const publisher = catalogRefresh<Model>({
            fallback: () => [],
            fetch: async () => [{ id: "new" }],
        });
        const ctx: any = {
            allowNetwork: true,
            signal: new AbortController().signal,
            publish: async () => {
                await Promise.resolve();
                order.push("published");
            },
        };

        await publisher(ctx).then(() => order.push("returned"));
        assert.deepEqual(order, ["published", "returned"]);
    });
});

const realFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = realFetch;
});

function stubFetch(response: any) {
    const calls: { url: any; init: any }[] = [];
    globalThis.fetch = (async (url: any, init: any) => {
        calls.push({ url, init });
        return response;
    }) as any;
    return calls;
}

describe("fetchModelList", () => {
    const signal = () => new AbortController().signal;

    it("returns the data array and sends the api key as a bearer token", async () => {
        const calls = stubFetch({ ok: true, json: async () => ({ data: [{ id: "a" }] }) });

        assert.deepEqual(
            await fetchModelList("https://vendor/models", "Vendor catalog", {
                apiKey: "secret",
                signal: signal(),
                timeoutMs: 60_000,
            }),
            [{ id: "a" }],
        );
        assert.equal(calls[0]!.url, "https://vendor/models");
        assert.deepEqual(calls[0]!.init.headers, { Accept: "application/json", Authorization: "Bearer secret" });
        assert.ok(calls[0]!.init.signal instanceof AbortSignal);
        assert.equal(calls[0]!.init.signal.aborted, false);
    });

    it("omits the Authorization header without a key", async () => {
        const calls = stubFetch({ ok: true, json: async () => ({ data: [] }) });

        await fetchModelList("https://vendor/models", "Vendor catalog", { signal: signal(), timeoutMs: 60_000 });
        assert.deepEqual(calls[0]!.init.headers, { Accept: "application/json" });
    });

    it("combines the caller's signal with the timeout", async () => {
        const calls = stubFetch({ ok: true, json: async () => ({ data: [] }) });
        const controller = new AbortController();
        controller.abort();

        await fetchModelList("https://vendor/models", "Vendor catalog", {
            signal: controller.signal,
            timeoutMs: 60_000,
        });
        assert.equal(calls[0]!.init.signal.aborted, true);
    });

    it("throws the status and body on a non-OK response", async () => {
        stubFetch({ ok: false, status: 401, text: async () => "nope" });

        await assert.rejects(
            fetchModelList("https://vendor/models", "Vendor catalog", { signal: signal(), timeoutMs: 60_000 }),
            /Vendor catalog failed: 401 nope/,
        );
    });

    it("throws when the response has no data array", async () => {
        stubFetch({ ok: true, json: async () => ({ data: {} }) });

        await assert.rejects(
            fetchModelList("https://vendor/models", "Vendor catalog", { signal: signal(), timeoutMs: 60_000 }),
            /Vendor catalog has no data array/,
        );
    });
});

describe("providerPersist", () => {
    it("stamps the provider and defaults api and baseUrl per model", () => {
        type Entry = { id: string; api?: string; baseUrl?: string };
        const persist = providerPersist<Entry>("vendor", "openai-completions", "https://vendor");

        assert.deepEqual(persist([{ id: "a" }, { id: "b", api: "other", baseUrl: "https://elsewhere" }]), [
            { id: "a", provider: "vendor", api: "openai-completions", baseUrl: "https://vendor" },
            { id: "b", provider: "vendor", api: "other", baseUrl: "https://elsewhere" },
        ]);
    });

    it("fits the persist slot of a ProviderModelConfig catalog", () => {
        const persist: (models: ProviderModelConfig[]) => ProviderModelConfig[] = providerPersist(
            "vendor",
            "openai-completions",
            "https://vendor",
        );
        assert.equal(typeof persist, "function");
    });
});

describe("OPENAI_COMPAT", () => {
    it("carries the shared OpenAI-compatible fields and no reasoning-effort flag", () => {
        assert.deepEqual(OPENAI_COMPAT, {
            supportsStore: false,
            supportsDeveloperRole: false,
            supportsUsageInStreaming: true,
            supportsStrictMode: false,
            maxTokensField: "max_tokens",
        });
        type ChatCompat = Extract<ProviderModelConfig, { reasoning: boolean }>["compat"];
        const compat: ChatCompat = { ...OPENAI_COMPAT, supportsReasoningEffort: true };
        assert.equal(compat?.supportsReasoningEffort, true);
    });
});

describe("perSession", () => {
    it("creates one id per key and keeps it", () => {
        let created = 0;
        const session = perSession(() => `id-${++created}`);

        assert.equal(session("a"), "id-1");
        assert.equal(session("a"), "id-1");
        assert.equal(session("b"), "id-2");
        assert.equal(session(undefined), "id-3");
        assert.equal(session(undefined), "id-3");
        assert.equal(created, 3);
    });
});

describe("payloadHook", () => {
    const transform = (payload: any) => ({ ...payload, shaped: true });

    it("shapes the payload pi's hook kept when there is no hook of our own", async () => {
        assert.deepEqual(await payloadHook(undefined, transform)({ a: 1 }, { id: "m" }), { a: 1, shaped: true });
    });

    it("keeps the original payload when pi's hook returns undefined", async () => {
        const hook = payloadHook({ onPayload: async () => undefined }, transform);
        assert.deepEqual(await hook({ a: 1 }, { id: "m" }), { a: 1, shaped: true });
    });

    it("shapes pi's replacement payload and passes it the model", async () => {
        const seen: any[] = [];
        const hook = payloadHook(
            {
                onPayload: async (payload: any, model: any) => {
                    seen.push([payload, model]);
                    return { ...payload, replaced: true };
                },
            },
            transform,
        );

        assert.deepEqual(await hook({ a: 1 }, { id: "m" }), { a: 1, replaced: true, shaped: true });
        assert.deepEqual(seen, [[{ a: 1 }, { id: "m" }]]);
    });
});
