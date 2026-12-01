import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
    argText,
    blocks,
    callRenderer,
    changeView,
    listView,
    markdownView,
    planTarget,
    statusArg,
    taskTarget,
    type PlanDetails,
} from "./src/format.ts";
import { openPlans } from "./src/inspector.ts";
import {
    excludePlans,
    listPlans,
    listText,
    planCount,
    planOverview,
    planText,
    plansDir,
    readPlan,
    repoRoot,
    STATUSES,
    taskLine,
    taskText,
    tasksText,
    writePlan,
    type Plan,
    type PlanStatus,
    type PlanTask,
} from "./src/store.ts";

/** Strict models inject literal "null" for optional params they omit; drop it from those only. */
function withoutNulls<T extends Record<string, unknown>>(params: T, optionals: readonly (keyof T & string)[]): T {
    const copy: Record<string, unknown> = { ...params };
    for (const key of optionals) if (copy[key] === null || copy[key] === "null") delete copy[key];
    return copy as T;
}

function taskList(value: unknown, field: string): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error(`${field} must be an array.`);
    // pi coerces a bare "null" for an array param into ["null"] before execute runs.
    return value.length === 1 && value[0] === "null" ? [] : (value as string[]);
}

export default function (pi: ExtensionAPI) {
    pi.registerTool({
        name: "plan",
        label: "Plan",
        description:
            "Create a plan for multi-step work at .pi/plans/<id>.json: the goal and the detail a cold reader needs. Add tasks with plan_task.",
        promptSnippet:
            "Create a plan for multi-step work in this project: its goal and detail, then plan_task for each verifiable step",
        promptGuidelines: [
            "When another agent works a task, run `plan_get` with the plan and task and open its brief with that output, unchanged; update the plan here from the agent's result, since a second writer would overwrite plan state.",
            "`plan_update` a task to `in_progress` when work starts, to `completed` only after its goal's check passed and with the result in the note (for example `npm test -- packages/x: 42 passed`), to `blocked` with what remains while its outcome is unproven, and to `cancelled` with the reason when the task is dropped (the user decided against it, or another task superseded it).",
            "When the last task is `completed` or `cancelled`, run the plan `goal`'s check and record the result as a plan note.",
            'When the user refers to a plan by a loose name ("continue the npc draft"), run `plan_list`, then `plan_get` with the matching `plan` id.',
        ],
        parameters: Type.Object({
            plan: Type.String({ description: "Plan id in kebab-case, for example my-plan." }),
            title: Type.String({
                description: "A three to eight word summary of the outcome, shown in plan_list and the inspector.",
            }),
            goal: Type.String({ description: "The observable outcome and the check that proves it." }),
            detail: Type.String({
                description:
                    "Markdown sections: current behaviour with path:line, problem, chosen design and rejected alternatives, accepted behaviour changes, out of scope, open questions.",
            }),
        }),
        executionMode: "sequential",

        async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
            const { plan: id, title, goal, detail } = rawParams;
            if (!argText(id) || !argText(title) || !argText(goal) || !argText(detail))
                throw new Error("plan needs plan, title, goal and detail.");
            const root = repoRoot(ctx.cwd);
            if (readPlan(root, id)) throw new Error(`Plan ${id} already exists; use plan_update or plan_get.`);
            const plan: Plan = { id, title, goal, detail, notes: [], tasks: [] };
            excludePlans(root);
            writePlan(root, plan);
            const text = `${plan.id} ${plan.title} ${planCount(plan)}`;
            return { content: [{ type: "text" as const, text }], details: { plan } };
        },

        renderCall: callRenderer(
            "plan",
            (args, theme) => `${planTarget(args, theme)} ${argText(args?.title)}`.trim(),
            (args) => blocks([argText(args?.goal), argText(args?.detail)]).join("\n"),
        ),

        renderResult: changeView,
    });

    pi.registerTool({
        name: "plan_task",
        label: "Plan task",
        description:
            "Append a task to a plan; ids follow insertion order (t1, t2, ...), and dependsOn names tasks already added.",
        parameters: Type.Object({
            plan: Type.String({ description: "Plan id." }),
            title: Type.String({
                description:
                    "The deliverable or behaviour in one line; plan_get and the inspector show it beside the id.",
            }),
            goal: Type.String({ description: "Observable result, with the command to run and its expected output." }),
            detail: Type.String({
                description: "Approach, interfaces to match, pitfalls, and a Where: line citing path:line.",
            }),
            dependsOn: Type.Optional(
                Type.Array(Type.String(), { description: "Task ids this task waits on, such as t1." }),
            ),
            status: Type.Optional(StringEnum(STATUSES, { description: "Defaults to pending." })),
            notes: Type.Optional(
                Type.Array(Type.String(), { description: "Existing notes or log lines for this task." }),
            ),
        }),
        executionMode: "sequential",

        async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
            const params = withoutNulls(rawParams, ["dependsOn", "status", "notes"]);
            const { root, respond, requirePlan } = scoped(ctx, params.plan);
            const plan = requirePlan();
            // Append-only: a dependsOn id can only name a task already in the plan, so no order check is needed.
            const id = `t${plan.tasks.length + 1}`;
            if (!argText(params.title) || !argText(params.goal))
                throw new Error(`${id} needs a title, a goal and the check that proves it.`);
            if (!argText(params.detail))
                throw new Error(`${id} needs a detail: the approach, the interfaces and a Where: path:line.`);
            const dependsOn = taskList(params.dependsOn, `${id} dependsOn`);
            for (const other of dependsOn)
                if (!plan.tasks.some((item) => item.id === other))
                    throw new Error(`${id} dependsOn ${other}, a task this plan lacks.`);
            const task: PlanTask = {
                id,
                title: params.title,
                goal: params.goal,
                detail: params.detail,
                dependsOn,
                status: (params.status ?? "pending") as PlanStatus,
                notes: taskList(params.notes, `${id} notes`),
            };
            plan.tasks.push(task);
            writePlan(root, plan);
            return respond(`${taskLine(task)}\n${plan.id} ${planCount(plan)}`, {
                plan,
                id: task.id,
            });
        },

        renderCall: callRenderer(
            "plan_task",
            (args, theme) => `${planTarget(args, theme)} ${argText(args?.title)}`.trim(),
            (args, theme) =>
                blocks([
                    argText(args?.goal),
                    argText(args?.detail),
                    Array.isArray(args?.dependsOn) ? `dependsOn ${argText(args.dependsOn.join(" "))}` : "",
                    statusArg(theme, args?.status),
                ]).join("\n"),
        ),

        renderResult: changeView,
    });

    pi.registerTool({
        name: "plan_update",
        label: "Update plan",
        description:
            "Change one task's status or notes, or add a note to the plan; set no task for a cross-task ruling.",
        parameters: Type.Object({
            plan: Type.String({ description: "Plan id." }),
            task: Type.Optional(
                Type.String({ description: "Task id to change; omit to add a note to the plan instead." }),
            ),
            status: Type.Optional(
                StringEnum(STATUSES, {
                    description: "The task's new state; blocked and cancelled need a note saying what remains or why.",
                }),
            ),
            note: Type.Optional(
                Type.String({
                    description: "The note to append.",
                }),
            ),
        }),
        executionMode: "sequential",

        async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
            const params = withoutNulls(rawParams, ["task", "status", "note"]);
            const { root, respond, requirePlan } = scoped(ctx, params.plan);
            const plan = requirePlan();
            if (!params.task) {
                if (!params.note) throw new Error("plan_update needs task, or a note for the plan.");
                plan.notes.push(params.note);
                writePlan(root, plan);
                const progress = `${plan.id} ${planCount(plan)}`;
                return respond(`note: ${params.note}\n${progress}`, { plan, note: params.note });
            }
            if (!params.status && !params.note) throw new Error("plan_update needs status or note.");
            const task = plan.tasks.find((item) => item.id === params.task);
            if (!task) throw new Error(`Plan ${plan.id} has no task ${params.task}.`);
            if (params.status) task.status = params.status as PlanStatus;
            if (params.note) task.notes.push(params.note);
            writePlan(root, plan);
            // The model already holds the plan; echo only what changed and where it now stands.
            const progress = `${plan.id} ${planCount(plan)}`;
            return respond(`${taskLine(task)}\n${progress}`, {
                plan,
                id: task.id,
                ...(params.note ? { note: params.note } : {}),
            });
        },

        renderCall: callRenderer(
            "plan_update",
            (args, theme) =>
                [planTarget(args, theme), taskTarget(args, theme), statusArg(theme, args?.status)]
                    .filter(Boolean)
                    .join(" "),
            (args) => argText(args?.note),
        ),

        renderResult: changeView,
    });

    pi.registerTool({
        name: "plan_get",
        label: "Get plan",
        description:
            "Read a plan: without task its header and one row per task, with task its header and that task's goal, detail and notes.",
        parameters: Type.Object({
            plan: Type.String({ description: "Plan id." }),
            task: Type.Optional(
                Type.String({ description: "Task id to read alone, with the plan's goal and detail." }),
            ),
        }),
        executionMode: "sequential",

        async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
            const params = withoutNulls(rawParams, ["task"]);
            const { respond, requirePlan } = scoped(ctx, params.plan);
            const plan = requirePlan();
            const task = params.task ? plan.tasks.find((item) => item.id === params.task) : undefined;
            if (params.task && !task) throw new Error(`Plan ${plan.id} has no task ${params.task}.`);
            const text = task ? taskText(plan, task) : planOverview(plan);
            return respond(text, { text });
        },

        renderCall: callRenderer("plan_get", (args, theme) =>
            [planTarget(args, theme), taskTarget(args, theme)].filter(Boolean).join(" "),
        ),

        renderResult: markdownView,
    });

    pi.registerTool({
        name: "plan_list",
        label: "List plans",
        description: "List every plan, newest first; with plan, that plan's tasks with their ids and statuses.",
        parameters: Type.Object({
            plan: Type.Optional(Type.String({ description: "Plan id." })),
        }),
        executionMode: "sequential",

        renderCall: callRenderer("plan_list", (args, theme) => (argText(args?.plan) ? planTarget(args, theme) : "")),

        async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
            const params = withoutNulls(rawParams, ["plan"]);
            if (params.plan) {
                const { respond, requirePlan } = scoped(ctx, params.plan);
                const plan = requirePlan();
                return respond(tasksText(plan), { plan });
            }
            const root = repoRoot(ctx.cwd);
            const list = listPlans(root);
            return {
                content: [{ type: "text" as const, text: listText(root, list) }],
                details: { list },
            };
        },

        renderResult: listView,
    });

    /** Per call: the repo root, the result builder, and the plan the call names. */
    function scoped(ctx: ExtensionContext, id: string) {
        const root = repoRoot(ctx.cwd);
        return {
            root,
            respond(text: string, extra: PlanDetails = {}) {
                return { content: [{ type: "text" as const, text }], details: extra };
            },
            requirePlan() {
                const plan = readPlan(root, id);
                if (!plan) throw new Error(`No plan ${id} in ${plansDir(root)}; run plan_list for the ids.`);
                return plan;
            },
        };
    }

    pi.registerCommand("plan", {
        description: "Show every plan in the inspector; /plan <id> opens it on that plan",
        handler: async (args, ctx) => {
            const root = repoRoot(ctx.cwd);
            const list = listPlans(root);
            const id = args.trim();
            if (id) {
                let plan: Plan | undefined;
                try {
                    plan = readPlan(root, id);
                } catch (error) {
                    ctx.ui.notify((error as Error).message, "error");
                    return;
                }
                if (!plan) {
                    ctx.ui.notify(`No plan ${id} in ${plansDir(root)}.`, "error");
                    return;
                }
                if (ctx.mode !== "tui") {
                    ctx.ui.notify(planText(plan), "info");
                    return;
                }
                await openPlans(ctx, list, id);
                return;
            }
            if (ctx.mode !== "tui") {
                ctx.ui.notify(listText(root, list), "info");
                return;
            }
            if (!list.plans.length && !list.unreadable.length) {
                ctx.ui.notify(`No plans in ${plansDir(root)}.`, "info");
                return;
            }
            await openPlans(ctx, list, undefined);
        },
    });
}
