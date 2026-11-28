import { execFileSync } from "node:child_process";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    renameSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export type PlanStatus = (typeof STATUSES)[number];

export type PlanTask = {
    id: string;
    title: string;
    goal: string;
    detail: string;
    dependsOn: string[];
    status: PlanStatus;
    notes: string[];
};

export type Plan = {
    id: string;
    title: string;
    goal: string;
    detail: string;
    notes: string[];
    tasks: PlanTask[];
};

export type PlanList = {
    plans: Plan[];
    unreadable: string[];
};

/** One status vocabulary for the tool results and the /plan overlay. */
export const STATUSES = ["todo", "doing", "done", "blocked"] as const;

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PLANS_IGNORE = ".pi/plans/";

/** Plans live at <repoRoot>/.pi/plans, beside pi-delegate's .pi/worktrees; outside git, the session cwd is the root. */
export function repoRoot(cwd: string): string {
    try {
        return (
            execFileSync("git", ["rev-parse", "--show-toplevel"], {
                cwd,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
            }).trim() || cwd
        );
    } catch {
        return cwd;
    }
}

export function plansDir(root: string): string {
    return join(root, ".pi", "plans");
}

function planPath(root: string, id: string): string {
    if (!ID.test(id)) throw new Error(`Plan id "${id}" must be kebab-case, for example my-plan.`);
    return join(plansDir(root), `${id}.json`);
}

function isTask(value: unknown): value is PlanTask {
    const task = value as PlanTask;
    return (
        typeof task?.id === "string" &&
        typeof task.title === "string" &&
        typeof task.goal === "string" &&
        typeof task.detail === "string" &&
        Array.isArray(task.dependsOn) &&
        Array.isArray(task.notes) &&
        STATUSES.includes(task.status)
    );
}

/** A file without the current shape is no plan: old files stay unreadable instead of crashing a renderer. */
function isPlan(value: unknown): value is Plan {
    const plan = value as Plan;
    return (
        Array.isArray(plan?.tasks) &&
        plan.tasks.every(isTask) &&
        typeof plan.id === "string" &&
        typeof plan.title === "string" &&
        typeof plan.goal === "string" &&
        typeof plan.detail === "string" &&
        Array.isArray(plan.notes)
    );
}

export function readPlan(root: string, id: string): Plan | undefined {
    try {
        const value: unknown = JSON.parse(readFileSync(planPath(root, id), "utf8"));
        return isPlan(value) ? value : undefined;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
}

export function writePlan(root: string, plan: Plan): void {
    const file = planPath(root, plan.id);
    mkdirSync(dirname(file), { recursive: true });
    // Temp file plus rename: a crash mid-write leaves the previous plan intact.
    // shortcut: one writer, no lock; add one if a second process can write plans
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(plan, null, 2)}\n`);
    renameSync(tmp, file);
}

export function listPlans(root: string): PlanList {
    let files: string[];
    try {
        files = readdirSync(plansDir(root));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { plans: [], unreadable: [] };
        throw error;
    }
    // Newest write first: the plan being worked on outranks an abandoned one.
    const newest = files
        .filter((name) => name.endsWith(".json"))
        .flatMap((file) => {
            try {
                return [{ file, mtime: statSync(join(plansDir(root), file)).mtimeMs }];
            } catch {
                return [];
            }
        })
        .sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file));
    const plans: Plan[] = [];
    const unreadable: string[] = [];
    for (const { file } of newest) {
        try {
            const value: unknown = JSON.parse(readFileSync(join(plansDir(root), file), "utf8"));
            if (!isPlan(value)) throw new Error("not a plan");
            plans.push(value);
        } catch {
            unreadable.push(file.slice(0, -5));
        }
    }
    return { plans, unreadable };
}

/** Adds .pi/plans/ to the repo's info/exclude once, the way pi-delegate hides .pi/worktrees. */
export function excludePlans(root: string): void {
    try {
        const file = resolve(
            root,
            execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], {
                cwd: root,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
            }).trim(),
        );
        const current = existsSync(file) ? readFileSync(file, "utf8") : "";
        if (
            current
                .split("\n")
                .map((line) => line.trim())
                .includes(PLANS_IGNORE)
        )
            return;
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}${PLANS_IGNORE}\n`);
    } catch {
        // Not a git repo, or a .git that cannot be written; plans stay untracked either way.
    }
}

export function doneCount(plan: Plan): number {
    return plan.tasks.filter((task) => task.status === "done").length;
}

/** The first todo task whose blockers are all done, the one to dispatch next. */
export function nextTask(plan: Plan): PlanTask | undefined {
    const done = new Set(plan.tasks.filter((task) => task.status === "done").map((task) => task.id));
    return plan.tasks.find((task) => task.status === "todo" && task.dependsOn.every((id) => done.has(id)));
}

export function taskLine(task: PlanTask): string {
    const parts = [`${task.id} [${task.status}] ${task.title}`];
    if (task.dependsOn.length) parts.push(`dependsOn ${task.dependsOn.join(" ")}`);
    return parts.join(" — ");
}

/** Notes as list items; a continuation line indents by two so it stays inside its item. */
export function noteItem(note: string): string[] {
    const [first = "", ...rest] = note.split("\n");
    return [`- ${first}`, ...rest.map((line) => `  ${line}`)];
}

function planBlock(plan: Plan): string {
    return [
        `# Plan ${plan.id}: ${plan.title} (${doneCount(plan)}/${plan.tasks.length} done)`,
        "",
        "## Goal",
        plan.goal,
        "",
        "## Detail",
        plan.detail,
        ...(plan.notes.length ? ["", "## Notes", ...plan.notes.flatMap(noteItem)] : []),
    ].join("\n");
}

function taskBlock(task: PlanTask): string {
    return [
        `## Task ${task.id} [${task.status}]: ${task.title}`,
        ...(task.dependsOn.length ? [`Depends on: ${task.dependsOn.join(", ")}`] : []),
        "",
        "### Goal",
        task.goal,
        "",
        "### Detail",
        task.detail,
        ...(task.notes.length ? ["", "### Notes", ...task.notes.flatMap(noteItem)] : []),
    ].join("\n");
}

/** The full plan as markdown: the header, then every task as its own section. */
export function planText(plan: Plan): string {
    return [planBlock(plan), ...plan.tasks.map((task) => taskBlock(task))].join("\n\n");
}

/** The same plan header, then the one task an executor works from. */
export function taskText(plan: Plan, task: PlanTask): string {
    return [planBlock(plan), taskBlock(task)].join("\n\n");
}

/** The plan header, then one row per task: the whole plan without every task's detail. */
export function planOverview(plan: Plan): string {
    return [planBlock(plan), ...(plan.tasks.length ? ["", "## Tasks", ...plan.tasks.map(taskLine)] : [])].join("\n");
}

export function listText(root: string, list: PlanList): string {
    if (!list.plans.length && !list.unreadable.length) return `No plans in ${plansDir(root)}.`;
    return [
        ...list.plans.map((plan) => `${plan.id} ${plan.title} ${planCount(plan)}`),
        ...list.unreadable.map((name) => `? ${name} unreadable`),
    ].join("\n");
}

/** plan_list's drill-down: one line per task, in plan order; a plan without tasks says so. */
export function tasksText(plan: Plan): string {
    return plan.tasks.map(taskLine).join("\n") || `No tasks in ${plan.id} yet.`;
}

export function planCount(plan: Plan): string {
    return `${doneCount(plan)}/${plan.tasks.length}`;
}

/** The plan's own status: done when every task is, doing while one is, todo otherwise. */
export function planStatus(plan: Plan): Exclude<PlanStatus, "blocked"> {
    if (plan.tasks.length && plan.tasks.every((task) => task.status === "done")) return "done";
    return plan.tasks.some((task) => task.status === "doing") ? "doing" : "todo";
}
