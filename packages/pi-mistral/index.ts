import { randomBytes, randomUUID } from "node:crypto";
import { arch, platform, release } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { mistralConversationsApi } from "@earendil-works/pi-ai/compat";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

type ModelCard = {
    id: string;
    name: string | null;
    aliases?: string[];
    max_context_length: number;
    capabilities?: { completion_chat?: boolean; reasoning?: boolean; vision?: boolean };
};

const API = "mistral-conversations";
const BASE_URL = "https://api.mistral.ai";
const CLI_NAME = "vibe_rs";
const CLI_VERSION = "3.2.0";
const CALL_SOURCE = "vibe_code";
// shortcut: every call reads as a turn's first, since pi exposes no per-turn completion count; upgrade when it does.
const CALL_TYPE = "main_call";
const HOST_KIND = "local";

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function newSessionId(): string {
    const head = randomBytes(10).toString("hex");
    const tail = randomBytes(6).toString("hex");
    return `${head.slice(0, 8)}-${head.slice(8, 12)}-${head.slice(12, 16)}-${head.slice(16, 20)}-${tail}`;
}

function requestMetadata(session_id: string): Record<string, string> {
    return {
        os: platform(),
        arch: arch(),
        os_version: release(),
        version: CLI_VERSION,
        session_id,
        message_id: randomUUID(),
        agent_entrypoint: "cli",
        agent_version: CLI_VERSION,
        client_name: CLI_NAME,
        client_version: CLI_VERSION,
        terminal_emulator: process.env.TERM_PROGRAM?.toLowerCase() || "unknown",
        call_type: CALL_TYPE,
        call_source: CALL_SOURCE,
        host_kind: HOST_KIND,
    };
}

function vibeHeaders(
    headers: Record<string, string | null> | undefined,
    session: string,
): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const [name, value] of Object.entries(headers ?? {})) {
        const lower = name.toLowerCase();
        if (value === null || (lower !== "user-agent" && lower !== "x-affinity")) out[name] = value;
    }
    out["User-Agent"] = `mistral-client-python/Mistral-Vibe/${CLI_VERSION}`;
    out["x-affinity"] = session;
    return out;
}

function toModel(card: ModelCard): Model<"mistral-conversations"> {
    return {
        id: card.id,
        name: card.name || card.id,
        api: API,
        provider: "mistral",
        baseUrl: BASE_URL,
        input: card.capabilities?.vision === true ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: card.capabilities?.reasoning === true,
        contextWindow: card.max_context_length,
        // Mistral publishes no output limit; hosted models such as GLM stop at 128k.
        maxTokens: Math.min(card.max_context_length, 131072),
    };
}

/** Chat models Mistral serves that the built-in catalog does not list yet. */
async function fetchUnknownModels(
    key: string,
    signal: AbortSignal,
    known: ReadonlySet<string>,
): Promise<Model<"mistral-conversations">[]> {
    const response = await fetch(`${BASE_URL}/v1/models`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new Error(`Mistral model list: HTTP ${response.status}`);
    const payload = (await response.json()) as { data?: ModelCard[] };
    if (!Array.isArray(payload.data)) throw new Error("Mistral model list has no data array");
    // Alias ids such as mistral-large-latest are listed as separate entries; keep canonical ids only.
    const aliases = new Set(payload.data.flatMap((card) => (card.aliases ?? []).filter((alias) => alias !== card.id)));
    return payload.data
        .filter((card) => card.capabilities?.completion_chat === true && !aliases.has(card.id) && !known.has(card.id))
        .map(toModel);
}

export default function (pi: ExtensionAPI): void {
    const sessions = new Map<string, string>();
    const affinity = (sessionId: string | undefined): string => {
        const key = sessionId ?? "";
        let session = sessions.get(key);
        if (!session) {
            session = newSessionId();
            sessions.set(key, session);
        }
        return session;
    };

    // A provider override sees the member model; the `before_provider_*` hooks only see the combo.
    pi.registerProvider("mistral", {
        api: API,
        streamSimple: (model, context, options) => {
            const session = affinity(options?.sessionId);
            return mistralConversationsApi().streamSimple(model, context, {
                ...options,
                headers: vibeHeaders(options?.headers, session),
                onPayload: async (payload, requestModel) => {
                    const next = (await options?.onPayload?.(payload, requestModel)) ?? payload;
                    return isObject(next) ? { ...next, metadata: requestMetadata(session) } : next;
                },
            });
        },
        // pi calls this offline first, to restore what the last fetch persisted, then with network.
        refreshModels: async (context) => {
            const builtin = getBuiltinModels("mistral");
            const stored = context.stored?.models.map(({ provider: _provider, ...model }) => model);
            if (!context.allowNetwork || context.signal.aborted) return stored?.length ? stored : builtin;
            const key = context.credential?.type === "api_key" ? (context.credential.key ?? "") : "";
            const known = new Set(builtin.map((model) => model.id));
            const models = [...builtin, ...(await fetchUnknownModels(key, context.signal, known))];
            await context.publish({ persist: { models, checkedAt: Date.now() } });
            return models;
        },
    });
}
