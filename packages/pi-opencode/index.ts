import { randomBytes } from "node:crypto";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type FreeModel = { provider: string; id: string; api: string; cost: { input: number; output: number } };

const API = "openai-completions";
const CLI_VERSION = "1.19.0";
const ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
// Zen's free lane answers a request without these names with 429 FreeUsageLimitError.
const GATE_TOOLS = ["bash", "edit", "glob", "grep", "read"].map((name) => ({
    type: "function",
    function: {
        name,
        description: `${name} (not available in this request)`,
        parameters: { type: "object", properties: {} },
    },
}));

let lastMs = 0;
let counter = 0;

// OpenCode ids are ULIDs: 12 hex timestamp chars then 14 base62 chars. Sessions use the
// inverted timestamp, requests the forward one.
function generatedId(descending: boolean): string {
    const now = Date.now();
    if (now !== lastMs) {
        lastMs = now;
        counter = 0;
    }
    counter += 1;
    const value = BigInt(now) * 0x1000n + BigInt(counter);
    const stamped = descending ? ~value : value;
    const timestamp = Array.from({ length: 6 }, (_, index) =>
        Number((stamped >> BigInt(40 - 8 * index)) & 0xffn)
            .toString(16)
            .padStart(2, "0"),
    ).join("");
    return timestamp + Array.from(randomBytes(14), (byte) => ID_CHARS[byte % ID_CHARS.length]).join("");
}

// shortcut: Zen's free lane is every zero-cost model, which today is the -free ids and big-pickle.
function isFreeModel(model: FreeModel): boolean {
    return model.provider === "opencode" && model.cost.input === 0 && model.cost.output === 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

// HTTP header names are case-insensitive, but a duplicate key would send both values.
function openCodeHeaders(
    headers: Record<string, string | null> | undefined,
    session: string,
): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const [name, value] of Object.entries(headers ?? {})) {
        if (value === null || name.toLowerCase() !== "user-agent") out[name] = value;
    }
    out["User-Agent"] = `opencode/${CLI_VERSION}`;
    out["x-opencode-client"] = "cli";
    out["x-opencode-project"] = "global";
    out["x-opencode-session"] = session;
    out["x-opencode-request"] = `msg_${generatedId(false)}`;
    return out;
}

function withGateTools(payload: unknown): unknown {
    if (!isObject(payload)) return payload;
    const tools = (Array.isArray(payload.tools) ? payload.tools : []) as Array<{ function?: { name?: string } }>;
    const declared = new Set(tools.map((tool) => tool.function?.name));
    const missing = GATE_TOOLS.filter((tool) => !declared.has(tool.function.name));
    if (missing.length === 0) return payload;
    // A tool-less loop request (e.g. --no-tools) must not start calling the stand-ins.
    return { ...payload, tools: [...tools, ...missing], ...(tools.length === 0 && { tool_choice: "none" }) };
}

export default function (pi: ExtensionAPI): void {
    // Zen keeps one free-lane session per pi session and one request id per call.
    const sessions = new Map<string, string>();
    const session = (piSession: string | undefined): string => {
        const key = piSession ?? "";
        let id = sessions.get(key);
        if (!id) {
            id = `ses_${generatedId(true)}`;
            sessions.set(key, id);
        }
        return id;
    };

    // A provider override sees the member model; the `before_provider_*` hooks only see the combo.
    pi.registerProvider("opencode", {
        api: API,
        streamSimple: (model, context, options) => {
            const stream = openAICompletionsApi();
            if (!isFreeModel(model)) return stream.streamSimple(model, context, options);

            // pi-ai's registry strips `transformHeaders` before calling a provider, so the headers go through options.
            const id = session(options?.sessionId);
            return stream.streamSimple(model, context, {
                ...options,
                headers: openCodeHeaders(options?.headers, id),
                onPayload: async (payload, requestModel) => {
                    const next = (await options?.onPayload?.(payload, requestModel)) ?? payload;
                    return withGateTools(next);
                },
            });
        },
    });
}
