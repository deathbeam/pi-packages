/**
 * What pi hands a provider's refreshModels. Structural rather than pi-ai's RefreshModelsContext: a library that only
 * reads these fields takes no dependency on pi's model types, and a structural type keeps the return value assignable.
 */
type RefreshContext = {
    stored?: { models: readonly any[] };
    allowNetwork?: boolean;
    signal: AbortSignal;
    credential?: { type?: string; key?: string };
    publish(publication: { persist: { models: readonly any[]; checkedAt: number } }): unknown;
};

/**
 * The refreshModels body every catalog-backed provider shares: pi's own persisted catalog first, the consumer's
 * fallback when nothing was stored, and one network fetch published for the next session when pi allows it.
 */
export function catalogRefresh<T>(options: {
    /** The models this process knows without the network: a previous fetch, or pi's built-in catalog. */
    fallback: () => T[];
    /** Returns undefined to skip this refresh without publishing, e.g. a provider that has no api key yet. */
    fetch: (apiKey: string | undefined, signal: AbortSignal) => Promise<T[] | undefined>;
    /** Shapes the fetched models for persistence, e.g. filling in the provider name and defaults. */
    persist?: (models: T[]) => T[];
}): (context: RefreshContext) => Promise<T[]> {
    return async (context) => {
        // pi stores the provider on each model; a cached model carries the one its provider defaulted to.
        const cached = (context.stored?.models ?? []).map(({ provider: _provider, ...model }) => model);
        const known = cached.length > 0 ? cached : options.fallback();
        if (!context.allowNetwork || context.signal.aborted) return known;

        const apiKey = context.credential?.type === "api_key" ? context.credential.key : undefined;
        const models = await options.fetch(apiKey, context.signal);
        if (!models) return known;
        await context.publish({
            persist: { models: options.persist ? options.persist(models) : models, checkedAt: Date.now() },
        });
        return models;
    };
}
