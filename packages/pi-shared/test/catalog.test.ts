import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { catalogRefresh } from "../src/catalog.ts";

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
