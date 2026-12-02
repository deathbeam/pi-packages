import type { ThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

type CatalogEntry = {
    id?: unknown;
    owned_by?: unknown;
    modality?: unknown;
    output_modality?: unknown;
    input_token_limit?: unknown;
    max_output_tokens?: unknown;
    reasoning_levels?: unknown;
    upstream_label?: unknown;
    pricing?: {
        min_ask_in?: unknown;
        min_ask_out?: unknown;
        official_in?: unknown;
        official_out?: unknown;
    };
};

type ComboEntry = {
    slug?: unknown;
    name?: unknown;
    members?: { kind?: unknown; model?: unknown; alias?: unknown }[];
};

const BASE_URL = "https://api.inferhub.dev/v1";
const ANTHROPIC_BASE_URL = "https://api.inferhub.dev";
const MANAGEMENT_URL = "https://inferhub.dev/api";
const API = "openai-completions";
const PI_THINKING_LEVELS = [
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
] as const satisfies readonly ThinkingLevel[];

const COMPAT = {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: true,
    supportsUsageInStreaming: true,
    supportsStrictMode: false,
    maxTokensField: "max_tokens",
} as const;
// Z.AI's own knobs, as pi's built-in zai provider sets them.
const GLM_COMPAT = { thinkingFormat: "zai", zaiToolStream: true } as const;

function thinkingLevelMap(advertised: string[]): ThinkingLevelMap {
    const map: ThinkingLevelMap = { off: "none" };
    for (const level of PI_THINKING_LEVELS) {
        const supported = advertised.length > 0 ? advertised.includes(level) : level !== "xhigh" && level !== "max";
        map[level] = supported ? level : null;
    }
    return map;
}

function normalizeName(id: string): string {
    return (id.split("/").pop() ?? id).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function smallest(sources: CatalogEntry[], value: (entry: CatalogEntry) => unknown, fallback: number): number {
    const numbers = sources
        .map(value)
        .filter((entry): entry is number => typeof entry === "number" && Number.isFinite(entry) && entry >= 0);
    return numbers.length > 0 ? Math.min(...numbers) : fallback;
}

function commonLevels(sources: CatalogEntry[]): string[] {
    const [first = [], ...rest] = sources.map((entry): string[] =>
        Array.isArray(entry.reasoning_levels)
            ? entry.reasoning_levels.filter((level): level is string => typeof level === "string")
            : [],
    );
    return first.filter((level) => rest.every((levels) => levels.includes(level)));
}

function toPiModel(
    entry: CatalogEntry,
    members: CatalogEntry[],
    displayName?: string,
): ProviderModelConfig | undefined {
    if (typeof entry.id !== "string" || !entry.id || entry.output_modality === "image") return undefined;

    const sources = members.length > 0 ? members : [entry];
    const label = sources.find(
        (source) => typeof source.upstream_label === "string" && source.upstream_label,
    )?.upstream_label;
    // A combo is routed by the provider, not by whatever its slug looks like.
    const bare = entry.id.startsWith("combo/") ? "" : entry.id.split("/").at(-1)!.toLowerCase();

    return {
        ...(bare.startsWith("claude") ? { api: "anthropic-messages", baseUrl: ANTHROPIC_BASE_URL } : {}),
        ...(/^gpt-\d/.test(bare) ? { api: "openai-responses" } : {}),
        id: entry.id,
        name: displayName ?? (typeof label === "string" ? label : entry.id),
        reasoning: true,
        thinkingLevelMap: thinkingLevelMap(commonLevels(sources)),
        input: sources.every((source) => typeof source.modality === "string" && source.modality.includes("image"))
            ? ["text", "image"]
            : ["text"],
        cost: {
            input: smallest(sources, (source) => source.pricing?.min_ask_in ?? source.pricing?.official_in, 0),
            output: smallest(sources, (source) => source.pricing?.min_ask_out ?? source.pricing?.official_out, 0),
            cacheRead: 0,
            cacheWrite: 0,
        },
        // A 0 limit is missing data, unlike a 0 price, so it falls back to the default.
        contextWindow: smallest(sources, (source) => source.input_token_limit || undefined, 128000),
        maxTokens: smallest(sources, (source) => source.max_output_tokens || undefined, 16384),
        compat: { ...COMPAT, ...(bare.startsWith("glm") ? GLM_COMPAT : {}) },
    };
}

function groupByName(entries: CatalogEntry[]): Map<string, CatalogEntry[]> {
    const byName = new Map<string, CatalogEntry[]>();
    for (const entry of entries) {
        if (typeof entry.id !== "string" || entry.owned_by === "alias") continue;
        const key = normalizeName(entry.id);
        const list = byName.get(key);
        if (list) list.push(entry);
        else byName.set(key, [entry]);
    }
    return byName;
}

// An alias borrows the entries sharing its name; anything else stands for itself.
function sourcesFor(entry: CatalogEntry, byName: Map<string, CatalogEntry[]>): CatalogEntry[] {
    const group =
        entry.owned_by === "alias" && typeof entry.id === "string" ? byName.get(normalizeName(entry.id)) : undefined;
    return group?.length ? group : [entry];
}

function buildModels(entries: CatalogEntry[]): ProviderModelConfig[] {
    const byName = groupByName(entries);
    return entries.flatMap((entry) => {
        const model = toPiModel(entry, sourcesFor(entry, byName));
        return model ? [model] : [];
    });
}

// Combos are only listed by the management API and are routed as "combo/<slug>".
function buildComboModels(entries: CatalogEntry[], combos: ComboEntry[]): ProviderModelConfig[] {
    const byName = groupByName(entries);
    const byId = new Map(
        entries.flatMap((entry) => (typeof entry.id === "string" ? [[entry.id, entry] as const] : [])),
    );
    return combos.flatMap((combo) => {
        if (typeof combo.slug !== "string" || !combo.slug) return [];
        const members = (Array.isArray(combo.members) ? combo.members : []).flatMap((member) => {
            const id = member.kind === "alias" ? member.alias : member.model;
            const entry = typeof id === "string" ? byId.get(id) : undefined;
            return entry ? sourcesFor(entry, byName) : [];
        });
        // Without a single known member the combo has no limits, prices or api to offer.
        if (members.length === 0) return [];
        const model = toPiModel(
            { id: `combo/${combo.slug}` },
            members,
            typeof combo.name === "string" ? combo.name : undefined,
        );
        return model ? [model] : [];
    });
}

async function fetchCombos(apiKey: string, signal: AbortSignal): Promise<ComboEntry[]> {
    const response = await fetch(`${MANAGEMENT_URL}/combos`, {
        headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
        signal,
    });
    if (!response.ok) return [];
    const payload: unknown = await response.json();
    return Array.isArray(payload) ? payload : [];
}

async function fetchCatalog(apiKey: string, signal: AbortSignal): Promise<ProviderModelConfig[]> {
    const [response, combos] = await Promise.all([
        fetch(`${BASE_URL}/models`, {
            headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
            signal,
        }),
        // Combos are a bonus: the management API can rate-limit or fail without costing us the catalog.
        fetchCombos(apiKey, signal).catch(() => []),
    ]);
    if (!response.ok) {
        throw new Error(`InferHub model catalog failed: ${response.status} ${await response.text()}`);
    }
    const payload = (await response.json()) as { data?: CatalogEntry[] };
    if (!Array.isArray(payload.data)) throw new Error("InferHub model catalog has no data array");
    return [...buildModels(payload.data), ...buildComboModels(payload.data, combos)];
}

// pi refreshes the catalog itself right after startup, through refreshModels below.
export default function (pi: ExtensionAPI) {
    let registry: ProviderModelConfig[] = [];

    pi.registerProvider("inferhub", {
        name: "InferHub",
        baseUrl: BASE_URL,
        apiKey: "$INFERHUB_API_KEY",
        api: API,
        models: registry,
        refreshModels: async (context) => {
            const cached = context.stored?.models.map(({ provider: _provider, ...model }) => model) ?? [];
            const known = cached.length > 0 ? cached : registry;
            if (!context.allowNetwork || context.signal.aborted) return known;

            const apiKey = context.credential?.type === "api_key" ? context.credential.key : undefined;
            if (!apiKey) return known;

            registry = await fetchCatalog(apiKey, context.signal);
            await context.publish({
                persist: {
                    models: registry.map((model) => ({
                        ...model,
                        provider: "inferhub",
                        api: model.api ?? API,
                        baseUrl: model.baseUrl ?? BASE_URL,
                    })),
                    checkedAt: Date.now(),
                },
            });
            return registry;
        },
    });
}
