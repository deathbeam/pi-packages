import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach } from "vitest";
import extension from "../index.ts";

initTheme("dark");

export type Setup = ReturnType<typeof setup>;

const dirs: string[] = [];

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export const plan = {
    plan: "foo",
    title: "ship the widget",
    goal: "the widget ships",
    detail: "src/widget.ts renders nothing yet",
};

export const wire = task({
    title: "wire the tool",
    goal: "npm run check: no errors",
    detail: "src/tool.ts",
    dependsOn: ["t1"],
});

export function project(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-plan-test-"));
    dirs.push(dir);
    return dir;
}

export function setup(cwd: string) {
    const tools: Record<string, any> = {};
    const commands: Record<string, any> = {};
    extension({
        registerTool: (tool: any) => (tools[tool.name] = tool),
        registerCommand: (name: string, command: any) => (commands[name] = command),
    } as any);
    const notes: string[] = [];
    const ctx: any = {
        cwd,
        mode: "tui",
        hasUI: true,
        isIdle: () => true,
        sessionManager: { getSessionFile: () => "/tmp/parent.jsonl" },
        newSession: async () => ({ cancelled: false }),
        ui: { notify: (message: string) => notes.push(message), confirm: async () => true },
    };
    return { tools, commands, ctx, notes };
}

export function call(setup: Setup, tool: string, params: Record<string, unknown> = {}): Promise<any> {
    return setup.tools[tool]!.execute("call", params, undefined, undefined, setup.ctx);
}

export function task(overrides: Record<string, unknown> = {}) {
    return { title: "render the widget", goal: "npm test -- widget: 1 passed", detail: "src/widget.ts", ...overrides };
}
/** pi's theme colors every row; assertions compare the visible characters. */
export function strip(line: string): string {
    return line.replace(/\u001b\[[0-9;]*m/g, "");
}

/** The shell, then one plan_task call per task: the calls in one turn run in order. */
export async function create(setup_: Setup, tasks: Record<string, unknown>[] = [task(), wire]) {
    await call(setup_, "plan", plan);
    for (const item of tasks) await call(setup_, "plan_task", { plan: "foo", ...item });
}
