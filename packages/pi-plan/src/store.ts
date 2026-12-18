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
import { basename, dirname, join, resolve } from "node:path";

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
export const STATUSES = ["pending", "in_progress", "completed", "cancelled", "blocked"] as const;

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PLANS_IGNORE = ".pi/plans/";

/** The git toplevel; outside git, the session cwd. */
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
    return join(plansRoot(root), ".pi", "plans");
}

/** Plans live at <root>/.pi/plans; a pi-delegate clone at <main>/.pi/worktrees/<id> uses the main tree's. */
function plansRoot(root: string): string {
    const worktrees = dirname(root);
    const pi = dirname(worktrees);
    return basename(worktrees) === "worktrees" && basename(pi) === ".pi" ? dirname(pi) : root;
}

function planPath(root: string, id: string): string {
    if (!ID.test(id)) throw new Error(`Plan id "${id}" must be kebab-case, for example my-plan.`);
    if (id === "run")
        throw new Error(
            `Plan id "run" is reserved: /plan run <id> starts a fresh session that executes a plan. Choose another id.`,
        );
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
        task.dependsOn.every((item) => typeof item === "string") &&
        Array.isArray(task.notes) &&
        task.notes.every((item) => typeof item === "string") &&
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
        Array.isArray(plan.notes) &&
        plan.notes.every((item) => typeof item === "string")
    );
}

function readPlanFile(file: string): Plan | undefined {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isPlan(value) ? value : undefined;
}

export function readPlan(root: string, id: string): Plan | undefined {
    try {
        return readPlanFile(planPath(root, id));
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
            const plan = readPlanFile(join(plansDir(root), file));
            if (!plan) throw new Error("not a plan");
            plans.push(plan);
        } catch {
            unreadable.push(file.slice(0, -5));
        }
    }
    // Live work first; the sort is stable, so mtime order holds within each status.
    const rank = { in_progress: 0, pending: 1, completed: 2 };
    plans.sort((a, b) => rank[planStatus(a)] - rank[planStatus(b)]);
    return { plans, unreadable };
}

/** Adds .pi/plans/ to the repo's info/exclude once, the way pi-delegate hides .pi/worktrees. */
export function excludePlans(root: string): void {
    // A worktree clone's plans live in the main tree, so that tree's .git gets the entry.
    root = plansRoot(root);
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

/** A task is closed once its work is over, finished or dropped; the reason for a drop lives in its notes. */
export function isClosed(task: PlanTask): boolean {
    return task.status === "completed" || task.status === "cancelled";
}

export function closedCount(plan: Plan): number {
    return plan.tasks.filter(isClosed).length;
}

/** The first pending task whose blockers are all completed, the one to dispatch next. */
export function nextTask(plan: Plan): PlanTask | undefined {
    const completed = new Set(plan.tasks.filter((task) => task.status === "completed").map((task) => task.id));
    return plan.tasks.find((task) => task.status === "pending" && task.dependsOn.every((id) => completed.has(id)));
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

function planHeading(plan: Plan): string {
    return `# Plan ${plan.id}: ${plan.title} (${closedCount(plan)}/${plan.tasks.length} closed)`;
}

function planBlock(plan: Plan): string {
    return [
        planHeading(plan),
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

/** The plan heading line, then the task an executor works from; the plan's goal and detail would repeat in every delegated brief. */
export function taskText(plan: Plan, task: PlanTask): string {
    return [planHeading(plan), taskBlock(task)].join("\n\n");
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
    return `${closedCount(plan)}/${plan.tasks.length}`;
}

/** The plan's own status: completed when every task is closed, in_progress while one is, pending otherwise. */
export function planStatus(plan: Plan): Exclude<PlanStatus, "blocked" | "cancelled"> {
    if (plan.tasks.length && plan.tasks.every(isClosed)) return "completed";
    return plan.tasks.some((task) => task.status === "in_progress") ? "in_progress" : "pending";
}
