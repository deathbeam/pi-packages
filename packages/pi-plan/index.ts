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

/** A list arg's ids, or undefined when absent: pi also sends an omitted array as ["null"]. */
function taskList(value: unknown, field: string): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw new Error(`${field} must be an array.`);
    return value.length === 1 && value[0] === "null" ? undefined : (value as string[]);
}

/** Whether following dependsOn from id leads back to target; the seen set stops a hand-edited cycle from hanging it. */
function leadsBack(plan: Plan, id: string, target: string, seen = new Set<string>()): boolean {
    if (id === target) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    const task = plan.tasks.find((item) => item.id === id);
    return task?.dependsOn.some((next) => leadsBack(plan, next, target, seen)) ?? false;
}

export default function (pi: ExtensionAPI) {
    pi.registerTool({
        name: "plan",
        label: "Plan",
        description:
            "Write a plan for multi-step work to .pi/plans/<id>.json with the goal and the detail a cold reader needs, then add tasks with plan_task.",
        promptSnippet:
            "Create a plan for multi-step work. Write its goal and detail, then one plan_task per verifiable step.",
        promptGuidelines: [
            "When another agent works a plan task, open its brief with the unchanged `plan_get` output for that plan and task, then add the plan context the task needs (constraints, design decisions, out of scope); that output holds only the plan title and the one task.",
            "When another agent finishes a plan task, record its result with `plan_update` yourself; a second writer would overwrite plan state.",
            "`plan_update` a task to `in_progress` when work starts, to `completed` only after its goal's check passed and with the result in the note (for example `npm test -- packages/x: 42 passed`), to `blocked` with what remains while its outcome is unproven, and to `cancelled` with the reason when the task is dropped (the user decided against it, or another task superseded it).",
            "When a plan's last task is `completed` or `cancelled`, run the plan `goal`'s check and record the result as a plan note.",
            'When the user refers to a plan by a loose name ("continue the npc draft"), run `plan_list`, then `plan_get` with the matching `plan` id.',
        ],
        parameters: Type.Object({
            plan: Type.String({ description: "Plan id in kebab-case, for example my-plan." }),
            title: Type.String({
                description: "Three to eight words naming the outcome, shown in plan_list and the inspector.",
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
                throw new Error("plan needs plan, title, goal and detail, each non-empty.");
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
        description: "Append a task to a plan. Ids follow insertion order, and dependsOn names tasks already added.",
        parameters: Type.Object({
            plan: Type.String({ description: "Plan id." }),
            title: Type.String({
                description: "One line naming the deliverable or behaviour; plan_get shows it beside the id.",
            }),
            goal: Type.String({ description: "Observable result, with the command to run and its expected output." }),
            detail: Type.String({
                description: "Approach, interfaces to match, pitfalls, and a Where: line citing path:line.",
            }),
            dependsOn: Type.Optional(
                Type.Array(Type.String(), {
                    description: "Ids of tasks already in the plan that this task waits on, such as t1.",
                }),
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
            const id = `t${plan.tasks.length + 1}`;
            if (!argText(params.title) || !argText(params.goal))
                throw new Error(`${id} needs a title, a goal and the check that proves it.`);
            if (!argText(params.detail))
                throw new Error(`${id} needs a detail with the approach, interfaces to match, and a Where: path:line.`);
            const dependsOn = taskList(params.dependsOn, `${id} dependsOn`) ?? [];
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
                notes: taskList(params.notes, `${id} notes`) ?? [],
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
            "Edit the plan or one of its tasks. title, goal and detail replace that field on the task named, or on the plan when no task is named; status and dependsOn need a task, and note is appended.",
        parameters: Type.Object({
            plan: Type.String({ description: "Plan id." }),
            task: Type.Optional(
                Type.String({ description: "Task id to change; omit to change the plan's own title, goal or detail." }),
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
            title: Type.Optional(Type.String({ description: "The new title, replacing the old one." })),
            goal: Type.Optional(Type.String({ description: "The new goal and the check that proves it." })),
            detail: Type.Optional(Type.String({ description: "The new detail markdown, replacing the old one." })),
            dependsOn: Type.Optional(
                Type.Array(Type.String(), {
                    description:
                        "The task's new blockers, replacing the old ones; every id must exist and form no cycle.",
                }),
            ),
        }),
        executionMode: "sequential",

        async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
            const params = withoutNulls(rawParams, ["task", "status", "note", "title", "goal", "detail", "dependsOn"]);
            const { root, respond, requirePlan } = scoped(ctx, params.plan);
            const plan = requirePlan();
            const title = argText(params.title);
            const goal = argText(params.goal);
            const detail = argText(params.detail);
            const dependsOn = taskList(params.dependsOn, "dependsOn");
            // The model already holds the plan; echo only what changed and where it now stands.
            if (!params.task) {
                if (params.status || dependsOn)
                    throw new Error("plan_update needs a task to change its status or dependsOn.");
                if (!params.note && !title && !goal && !detail)
                    throw new Error("plan_update needs a task, or a note, title, goal or detail for the plan.");
                if (title) plan.title = title;
                if (goal) plan.goal = goal;
                if (detail) plan.detail = detail;
                if (params.note) plan.notes.push(params.note);
                writePlan(root, plan);
                const head = params.note ? `note: ${params.note}\n` : "";
                return respond(`${head}${plan.id} ${plan.title} ${planCount(plan)}`, {
                    plan,
                    ...(params.note ? { note: params.note } : {}),
                });
            }
            if (!params.status && !params.note && !title && !goal && !detail && !dependsOn)
                throw new Error("plan_update needs status, note, title, goal, detail or dependsOn.");
            const task = plan.tasks.find((item) => item.id === params.task);
            if (!task) throw new Error(`Plan ${plan.id} has no task ${params.task}; plan_get lists the task ids.`);
            if (dependsOn) {
                for (const id of dependsOn) {
                    if (!plan.tasks.some((item) => item.id === id))
                        throw new Error(`${task.id} dependsOn ${id}, a task this plan lacks.`);
                    if (leadsBack(plan, id, task.id))
                        throw new Error(`${task.id} cannot depend on ${id}, which leads back to it.`);
                }
                task.dependsOn = dependsOn;
            }
            if (title) task.title = title;
            if (goal) task.goal = goal;
            if (detail) task.detail = detail;
            if (params.status) task.status = params.status as PlanStatus;
            if (params.note) task.notes.push(params.note);
            writePlan(root, plan);
            return respond(`${taskLine(task)}\n${plan.id} ${planCount(plan)}`, {
                plan,
                id: task.id,
                ...(params.note ? { note: params.note } : {}),
            });
        },

        renderCall: callRenderer(
            "plan_update",
            (args, theme) =>
                [planTarget(args, theme), taskTarget(args, theme), argText(args?.title), statusArg(theme, args?.status)]
                    .filter(Boolean)
                    .join(" "),
            (args) =>
                blocks([
                    argText(args?.goal),
                    argText(args?.detail),
                    Array.isArray(args?.dependsOn) ? `dependsOn ${argText(args.dependsOn.join(" "))}` : "",
                    argText(args?.note),
                ]).join("\n"),
        ),

        renderResult: changeView,
    });

    pi.registerTool({
        name: "plan_get",
        label: "Get plan",
        description:
            "Read a plan. Without task: the plan's title, goal, detail and notes, then one row per task. With task: the plan title, then that task's goal, detail and notes.",
        parameters: Type.Object({
            plan: Type.String({ description: "Plan id." }),
            task: Type.Optional(Type.String({ description: "Task id; returns only the plan title and that task." })),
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
        description: "List every plan, newest first; with plan, that plan's tasks with ids and statuses.",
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
