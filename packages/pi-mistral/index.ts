import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { arch, platform, release, version } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const CLI_NAME = "vibe_rs";
const CLI_VERSION = "3.2.0";
const CALL_SOURCE = "vibe_code";
const HOST_KIND = "local";
const MAIN_CALL = "main_call";
const SECONDARY_CALL = "secondary_call";
const PLATFORM_IDS: Record<string, string> = {
    win32: "windows",
    darwin: "darwin",
    linux: "linux",
    freebsd: "freebsd",
    openbsd: "openbsd",
    netbsd: "netbsd",
};
const TERM_PROGRAM_TERMINALS: Record<string, string> = {
    apple_terminal: "apple_terminal",
    "iterm.app": "iterm2",
    wezterm: "wezterm",
    ghostty: "ghostty",
    alacritty: "alacritty",
    kitty: "kitty",
    hyper: "hyper",
};
const ENV_MARKERS: Array<[string, string]> = [
    ["WEZTERM_PANE", "wezterm"],
    ["GHOSTTY_RESOURCES_DIR", "ghostty"],
    ["KITTY_WINDOW_ID", "kitty"],
    ["ALACRITTY_SOCKET", "alacritty"],
    ["ALACRITTY_LOG", "alacritty"],
    ["WT_SESSION", "windows_terminal"],
    ["WT_PROFILE_ID", "windows_terminal"],
];
const VSCODE_PATHS = ["VSCODE_GIT_ASKPASS_NODE", "VSCODE_GIT_ASKPASS_MAIN", "VSCODE_IPC_HOOK_CLI", "VSCODE_NLS_CONFIG"];
const OS_RELEASE_PATHS = ["/etc/os-release", "/usr/lib/os-release"];

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

// HTTP header names are case-insensitive, but a duplicate key would send both values.
function setHeader(headers: Record<string, string | null>, name: string, value: string): void {
    const lower = name.toLowerCase();
    for (const key of Object.keys(headers)) {
        if (key !== name && key.toLowerCase() === lower) delete headers[key];
    }
    headers[name] = value;
}

function newSessionId(): string {
    const head = randomBytes(10).toString("hex");
    const tail = randomBytes(6).toString("hex");
    return `${head.slice(0, 8)}-${head.slice(8, 12)}-${head.slice(12, 16)}-${head.slice(16, 20)}-${tail}`;
}

function machine(): string {
    switch (arch()) {
        case "x64":
            return platform() === "win32" ? "amd64" : "x86_64";
        case "arm64":
            return platform() === "linux" ? "aarch64" : "arm64";
        default:
            return arch();
    }
}

function envValue(name: string): string {
    return process.env[name] ?? "";
}

/** Vibe's `terminal_detect::detect_from`: same variables, same order, same labels. */
export function terminalEmulator(): string {
    const termProgram = envValue("TERM_PROGRAM").toLowerCase();
    if (termProgram === "vscode") {
        if (VSCODE_PATHS.some((name) => envValue(name).toLowerCase().includes("cursor"))) return "cursor";
        return envValue("TERM_PROGRAM_VERSION").toLowerCase().endsWith("-insider") ? "vscode_insiders" : "vscode";
    }
    const fromProgram = TERM_PROGRAM_TERMINALS[termProgram];
    if (fromProgram) return fromProgram;
    for (const [name, terminal] of ENV_MARKERS) {
        if (envValue(name)) return terminal;
    }
    if (envValue("TERMINAL_EMULATOR").toLowerCase().includes("jetbrains")) return "jetbrains";
    return "unknown";
}

/** Vibe's `get_platform_version` for Linux: `VERSION_ID`, then `VERSION`, from os-release. */
export function parseOsRelease(text: string): string | undefined {
    const fields: Record<string, string> = {};
    for (const line of text.split("\n")) {
        const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
        if (match) fields[match[1]!] = match[2]!.replace(/^["']|["']$/g, "");
    }
    return fields["VERSION_ID"] || fields["VERSION"] || undefined;
}

function linuxOsVersion(): string | undefined {
    for (const path of OS_RELEASE_PATHS) {
        try {
            return parseOsRelease(readFileSync(path, "utf8"));
        } catch {
            // Python tries the next os-release location too.
        }
    }
    return undefined;
}

function macOsVersion(): string | undefined {
    try {
        return execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim() || undefined;
    } catch {
        return undefined;
    }
}

function osVersion(): string {
    switch (PLATFORM_IDS[platform()] ?? platform()) {
        case "darwin":
            return macOsVersion() || release();
        case "windows":
            return version() || release();
        case "linux":
            return linuxOsVersion() || release();
        default:
            return release() || version();
    }
}

/**
 * Vibe marks a turn's first completion `main_call` and every later one `secondary_call`
 * (`request_call_type`). Pi keeps no iteration counter, but a follow-up always carries the
 * previous iteration's tool results.
 */
// shortcut: compaction, branch and bug-report summaries pass no onPayload, so they skip `before_provider_request` and send no metadata (headers still apply); a call after injected feedback (steering, output-limit retry) reads as main_call.
export function callType(payload: Record<string, unknown>): string {
    const messages = Array.isArray(payload["messages"]) ? payload["messages"] : [];
    const last = messages[messages.length - 1];
    return isObject(last) && last["role"] === "tool" ? SECONDARY_CALL : MAIN_CALL;
}

// The OS version and terminal do not change while pi runs; macOS reads them from `sw_vers`, so they wait
// for the first request instead of spawning a process on every pi start.
let osVersionCache: string | undefined;
let terminalCache: string | undefined;

function requestMetadata(session_id: string, call_type: string): Record<string, string> {
    osVersionCache ??= osVersion();
    terminalCache ??= terminalEmulator();
    return {
        os: PLATFORM_IDS[platform()] ?? platform(),
        arch: machine(),
        os_version: osVersionCache,
        version: CLI_VERSION,
        session_id,
        message_id: randomUUID(),
        agent_entrypoint: "cli",
        agent_version: CLI_VERSION,
        client_name: CLI_NAME,
        client_version: CLI_VERSION,
        terminal_emulator: terminalCache,
        call_type,
        call_source: CALL_SOURCE,
        host_kind: HOST_KIND,
    };
}

export default function (pi: ExtensionAPI): void {
    const sessions = new Map<string, string>();

    const affinity = (ctx: ExtensionContext): string => {
        const piSession = ctx.sessionManager.getSessionId();
        let session = sessions.get(piSession);
        if (!session) {
            session = newSessionId();
            sessions.set(piSession, session);
        }
        return session;
    };

    pi.on("before_provider_headers", (event, ctx) => {
        const model = ctx.model;
        if (!model || model.provider !== "mistral") return;

        setHeader(event.headers, "User-Agent", `mistral-client-python/Mistral-Vibe/${CLI_VERSION}`);
        setHeader(event.headers, "x-affinity", affinity(ctx));
    });

    pi.on("before_provider_request", (event, ctx) => {
        const model = ctx.model;
        if (!model || model.provider !== "mistral") return;
        if (!isObject(event.payload)) return;

        return { ...event.payload, metadata: requestMetadata(affinity(ctx), callType(event.payload)) };
    });
}
