import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import extension, { callType, parseOsRelease, terminalEmulator } from "../index.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

function loadExtension(): Record<string, Handler> {
    const handlers: Record<string, Handler> = {};
    extension({ on: (name: string, handler: Handler) => void (handlers[name] = handler) } as any);
    return handlers;
}

const ctx = { model: { provider: "mistral" }, sessionManager: { getSessionId: () => "pi-session" } };

function requestMetadata(payload: Record<string, unknown>): Record<string, string> {
    const handler = loadExtension()["before_provider_request"]!;
    const result = handler({ type: "before_provider_request", payload }, ctx) as { metadata: Record<string, string> };
    return result.metadata;
}

const TERMINAL_ENV = [
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "TERMINAL_EMULATOR",
    "VSCODE_IPC_HOOK_CLI",
    "WEZTERM_PANE",
    "WT_SESSION",
];

function setEnv(values: Record<string, string>): void {
    for (const name of TERMINAL_ENV) delete process.env[name];
    for (const [name, value] of Object.entries(values)) process.env[name] = value;
}

afterEach(() => setEnv({}));

describe("call_type", () => {
    it("marks a turn's first request main_call", () => {
        assert.equal(callType({ messages: [{ role: "system" }, { role: "user" }] }), "main_call");
        assert.equal(requestMetadata({ messages: [{ role: "user" }] })["call_type"], "main_call");
    });

    it("marks a request carrying tool results secondary_call", () => {
        const payload = { messages: [{ role: "user" }, { role: "assistant" }, { role: "tool" }] };
        assert.equal(callType(payload), "secondary_call");
        assert.equal(requestMetadata(payload)["call_type"], "secondary_call");
    });

    it("falls back to main_call without messages", () => {
        assert.equal(callType({}), "main_call");
    });
});

describe("terminal_emulator", () => {
    it("reads TERM_PROGRAM first", () => {
        setEnv({ TERM_PROGRAM: "iTerm.app", TERM_PROGRAM_VERSION: "3.5.0" });
        assert.equal(terminalEmulator(), "iterm2");
    });

    it("separates VS Code, its insiders build and Cursor", () => {
        setEnv({ TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "1.90.0" });
        assert.equal(terminalEmulator(), "vscode");
        setEnv({ TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "1.90.0-insider" });
        assert.equal(terminalEmulator(), "vscode_insiders");
        setEnv({ TERM_PROGRAM: "vscode", VSCODE_IPC_HOOK_CLI: "/tmp/cursor/1.2-main.sock" });
        assert.equal(terminalEmulator(), "cursor");
    });

    it("falls back to environment markers, then JetBrains, then unknown", () => {
        setEnv({ WEZTERM_PANE: "0", WT_SESSION: "1" });
        assert.equal(terminalEmulator(), "wezterm");
        setEnv({ TERMINAL_EMULATOR: "JetBrains-JediTerm" });
        assert.equal(terminalEmulator(), "jetbrains");
        setEnv({});
        assert.equal(terminalEmulator(), "unknown");
    });

    it("sends the detected terminal in the metadata", () => {
        setEnv({});
        assert.equal(requestMetadata({ messages: [] })["terminal_emulator"], terminalEmulator());
    });
});

describe("os_version", () => {
    it("reads VERSION_ID, then VERSION, from os-release", () => {
        assert.equal(
            parseOsRelease('NAME="Ubuntu"\nVERSION_ID="24.04"\nVERSION="24.04.1 LTS (Noble Numbat)"\n'),
            "24.04",
        );
        assert.equal(parseOsRelease('NAME="Debian"\nVERSION="12 (bookworm)"\n'), "12 (bookworm)");
    });

    it("returns undefined for an os-release without a version", () => {
        assert.equal(parseOsRelease('NAME="Arch Linux"\nID=arch\n'), undefined);
    });

    it("sends a non-empty os_version in the metadata", () => {
        assert.ok(requestMetadata({ messages: [] })["os_version"]);
    });
});
