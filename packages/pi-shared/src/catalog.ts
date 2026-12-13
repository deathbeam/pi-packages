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

/** The OpenAI-compatible fields every catalog provider shares; a caller adds its own `supportsReasoningEffort`. */
export const OPENAI_COMPAT = {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsUsageInStreaming: true,
    supportsStrictMode: false,
    maxTokensField: "max_tokens",
} as const;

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

/** Fetches one catalog page shaped `{ data: [...] }`; the Authorization header goes out only with a key. */
export async function fetchModelList<T>(
    url: string,
    label: string,
    options: { apiKey?: string; signal: AbortSignal; timeoutMs?: number },
): Promise<T[]> {
    const response = await fetch(url, {
        headers: {
            Accept: "application/json",
            ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
        },
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 15_000)]),
    });
    if (!response.ok) throw new Error(`${label} failed: ${response.status} ${await response.text()}`);
    const payload = (await response.json()) as { data?: unknown };
    if (!Array.isArray(payload.data)) throw new Error(`${label} has no data array`);
    return payload.data as T[];
}

/** The persist mapper a catalog provider registers: its id on every model, its api and baseUrl as the defaults. */
export function providerPersist<T extends { api?: string; baseUrl?: string }>(
    providerId: string,
    api: string,
    baseUrl: string,
): (models: T[]) => T[] {
    return (models) =>
        models.map(
            (model) =>
                ({ ...model, provider: providerId, api: model.api ?? api, baseUrl: model.baseUrl ?? baseUrl }) as T,
        );
}

/** One lazily created id per key, kept for the process: a provider's per-pi-session id. */
export function perSession(create: () => string): (key: string | undefined) => string {
    const sessions = new Map<string, string>();
    return (key) => {
        const mapKey = key ?? "";
        let id = sessions.get(mapKey);
        if (!id) {
            id = create();
            sessions.set(mapKey, id);
        }
        return id;
    };
}

/** pi's onPayload runs first and its result (the payload, when it returns undefined) is what the transform shapes. */
export function payloadHook(
    options: { onPayload?: (payload: any, model: any) => unknown | Promise<unknown> } | undefined,
    transform: (payload: any) => any,
): (payload: any, model: any) => Promise<any> {
    return async (payload, model) => transform((await options?.onPayload?.(payload, model)) ?? payload);
}
