import { randomBytes, randomUUID } from "node:crypto";
import { arch, platform, release } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mistralConversationsApi } from "@earendil-works/pi-ai/compat";

const API = "mistral-conversations";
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
    });
}
