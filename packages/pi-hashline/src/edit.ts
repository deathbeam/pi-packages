import { moreLines, resolveToCwd, sanitizeOutput } from "@deathbeam/pi-shared";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
    generateDiffString,
    renderDiff,
    withFileMutationQueue,
    type KeybindingHints,
    type Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type, type TSchema } from "typebox";
import { constants } from "fs";
import { access as fsAccess } from "fs/promises";
import {
    detectLineEnding,
    hasMixedLineEndings,
    loadFileKindAndText,
    normalizeToLF,
    resolveMutationTargetPath,
    restoreLineEndings,
    stripBom,
    writeFileAtomically,
} from "./fs";
import {
    applyHashlineEdits,
    computeAffectedLineRange,
    formatHashlineRegion,
    isTextReplaceKey,
    resolveEditAnchors,
    splitVisibleLines,
    type HashlineToolEdit,
    type NoopEdit,
} from "./hashline";
import { isRecord, normalizeEditRequest } from "./hashline/parse";
import { recoverStaleEdits } from "./recovery";
import {
    getReadSnapshot,
    getReadSnapshotVersions,
    isDuplicateAppliedPayload,
    recordAppliedEdit,
    recordNoopEdit,
    rememberReadSnapshot,
} from "./state";
import { loadPrompt, loadPromptGuidelines, throwIfAborted } from "./utils";

type EditRequestParams = {
    path: string;
    edits: HashlineToolEdit[];
};

type EditPipelineResult = {
    path: string;
    originalNormalized: string;
    originalContent: string;
    result: string;
    bom: string;
    originalEnding: "\r\n" | "\n";
    hadUtf8DecodeErrors: boolean;
    warnings: string[];
    noopEdits?: NoopEdit[];
    firstChangedLine?: number;
    lastChangedLine?: number;
};

// TParams is intentionally TSchema, not typeof hashlineEditToolSchema. The
// published `parameters` schema stays strict (additionalProperties, enum op)
// for the model, but prepareArguments treats params as unknown and defers
// validation to resolveEditAnchors during execute; typing it as
// Static<typeof hashlineEditToolSchema> would claim conformance that
// prepareArguments does not enforce (assertEditRequest is envelope-only).
type EditToolDefinition = ToolDefinition<TSchema, HashlineEditToolDetails>;

type ToolResult = {
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
    details: HashlineEditToolDetails;
};

type HashlineEditToolDetails = {
    diff: string;
    firstChangedLine?: number;
    warnings: string[];
};

type EditMeta = {
    firstChangedLine?: number;
    lastChangedLine?: number;
};

interface NoopResponseInput {
    path: string;
    noopEdits: NoopEdit[] | undefined;
    warnings: string[] | undefined;
}

interface SuccessResponseInput {
    originalNormalized: string;
    result: string;
    warnings: string[] | undefined;
    editMeta: EditMeta;
}

const hashlineEditOpSchema = Type.Unsafe<"replace" | "append" | "prepend">({
    type: "string",
    enum: ["replace", "append", "prepend"],
    description:
        '"replace" replaces the line at pos, or an inclusive pos..end range, with lines. "append" inserts lines after pos, or at EOF when pos is omitted. "prepend" inserts lines before pos, or at BOF when pos is omitted.',
});

const hashlineEditLinesSchema = Type.Array(Type.String(), {
    description: "replacement content, one array entry per line, no LINE#HASH prefix",
});

// Flat on purpose: pi-ai's strict transform and null normalization refuse
// object unions, and assertEditItem already enforces the per-op rules.
const hashlineEditItemSchema = Type.Object(
    {
        op: hashlineEditOpSchema,
        pos: Type.Optional(
            Type.String({
                description:
                    "start anchor (LINE#HASH from read). Required for replace. Omit to append at EOF or prepend at BOF.",
            }),
        ),
        end: Type.Optional(
            Type.String({
                description:
                    "inclusive end anchor (LINE#HASH) of the range to replace. Only replace supports end; omit it to replace only the line at pos.",
            }),
        ),
        lines: hashlineEditLinesSchema,
    },
    { additionalProperties: false },
);

const hashlineEditToolSchema = Type.Object(
    {
        path: Type.String({ description: "path" }),
        edits: Type.Array(hashlineEditItemSchema, { description: "edits over $path" }),
    },
    { additionalProperties: false },
);

const EDIT_DESC = loadPrompt(new URL("../prompts/edit.md", import.meta.url)).trim();

const EDIT_PROMPT_SNIPPET = loadPrompt(new URL("../prompts/edit-snippet.md", import.meta.url)).trim();

const EDIT_PROMPT_GUIDELINES = loadPromptGuidelines(new URL("../prompts/edit-guidelines.md", import.meta.url));

const ROOT_KEYS = new Set(["path", "edits"]);

const COLLAPSED_DIFF_LINES = 15;

/**
 * Edit response builders.
 *
 * `changed` response is only model-facing success mode. Rich post-edit payloads
 * belong in fresh `read` calls, not invisible `details` branches.
 */

const CHANGED_ANCHOR_TEXT_BUDGET_BYTES = 50 * 1024;
const ANCHORS_OMITTED_TEXT =
    "Anchors omitted for the edited lines; anchors from earlier reads usually still resolve for other lines. Read the edited region only if you need to edit it again.";

function warningsBlockOf(warnings: string[] | undefined): string {
    return warnings?.length ? `\n\nWarnings:\n${warnings.join("\n")}` : "";
}

/**
 * Model-facing anchor block for the changed region: fresh LINE#HASH lines the
 * model can chain into nearby follow-up edits without a re-read. Falls back to
 * a re-read hint when the region is unbounded or exceeds the text budget.
 */
function buildAnchorsBlock(resultLines: string[], anchorRange: { start: number; end: number } | null): string {
    if (!anchorRange) {
        return ANCHORS_OMITTED_TEXT;
    }
    const formatted = formatHashlineRegion(resultLines, anchorRange.start, anchorRange.end);
    const block = `--- Anchors ${anchorRange.start}-${anchorRange.end} ---\n${formatted}`;
    return Buffer.byteLength(block, "utf8") <= CHANGED_ANCHOR_TEXT_BUDGET_BYTES ? block : ANCHORS_OMITTED_TEXT;
}

function buildNoopResponse(input: NoopResponseInput): ToolResult {
    const { path, noopEdits, warnings } = input;

    const noopDetailsText = noopEdits?.length
        ? noopEdits
              .map(
                  (edit) =>
                      `Edit ${edit.editIndex}: replacement for ${edit.loc} is identical to current content:\n  ${edit.loc}: ${edit.currentContent}`,
              )
              .join("\n")
        : "The edits produced identical content.";

    return {
        content: [
            {
                type: "text",
                text: `No changes made to ${path}\n${noopDetailsText}${warningsBlockOf(warnings)}`,
            },
        ],
        details: {
            diff: "",
            firstChangedLine: undefined,
            warnings: [`No changes made to ${path}`, ...(warnings ?? [])],
        },
    };
}

function buildChangedResponse(input: SuccessResponseInput): ToolResult {
    const { result, warnings, originalNormalized, editMeta } = input;

    const warningsBlock = warningsBlockOf(warnings);

    const resultLines = splitVisibleLines(result);
    const anchorRange = computeAffectedLineRange(
        editMeta.firstChangedLine,
        editMeta.lastChangedLine,
        resultLines.length,
    );
    const anchorsBlock = buildAnchorsBlock(resultLines, anchorRange);

    const text = [anchorsBlock, warningsBlock.trimStart()].filter((section) => section.length > 0).join("\n\n");

    return {
        content: [{ type: "text", text }],
        details: {
            diff: generateDiffString(originalNormalized, result).diff,
            firstChangedLine: editMeta.firstChangedLine,
            warnings: warnings ?? [],
        },
    };
}

// prepareArguments runs before Pi's schema validation; reject native text-replace
// with anchor guidance here, leaving edit-item validation to resolveEditAnchors.
function assertEditRequest(request: unknown): asserts request is EditRequestParams {
    if (!isRecord(request)) {
        throw new Error("Edit request must be an object.");
    }

    const unknownRootKeys = Object.keys(request).filter((key) => !ROOT_KEYS.has(key));
    if (unknownRootKeys.length > 0) {
        const isTextReplace = unknownRootKeys.some(isTextReplaceKey);
        if (isTextReplace) {
            throw new Error(
                `Edit request contains unsupported fields: ${unknownRootKeys.join(", ")}. Text-replace edits are not supported; re-read the file and use "replace", "append", or "prepend" with LINE#HASH anchors.`,
            );
        }
        throw new Error(`Edit request contains unknown or unsupported fields: ${unknownRootKeys.join(", ")}.`);
    }

    if (typeof request.path !== "string" || request.path.length === 0) {
        throw new Error('Edit request requires a non-empty "path" string.');
    }

    if (!Array.isArray(request.edits)) {
        throw new Error('Edit request requires an "edits" array.');
    }
}

/** Resolve, validate, apply, and describe one edit request. */
async function executeEditPipeline(
    params: EditRequestParams,
    absolutePath: string,
    signal?: AbortSignal,
): Promise<EditPipelineResult> {
    const path = params.path;
    const toolEdits = params.edits;

    if (toolEdits.length === 0) {
        throw new Error("No edits provided.");
    }

    throwIfAborted(signal);
    try {
        await fsAccess(absolutePath, constants.R_OK | constants.W_OK);
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
            throw new Error(`File not found: ${path}. Use the write tool to create new files.`);
        }
        if (code === "EACCES" || code === "EPERM") {
            throw new Error(`File is not writable: ${path}`);
        }
        throw new Error(`Cannot access file: ${path}`);
    }

    throwIfAborted(signal);
    const file = await loadFileKindAndText(absolutePath);
    if (file.kind === "directory") {
        throw new Error(`Path is a directory: ${path}. Use ls to inspect directories.`);
    }
    if (file.kind === "image") {
        throw new Error(`Path is an image file: ${path}. Hashline edit only supports text files.`);
    }
    if (file.kind === "binary") {
        throw new Error(
            `Path is a binary file: ${path} (${file.description}). Hashline edit only supports text files.`,
        );
    }

    throwIfAborted(signal);
    const { bom, text: rawContent } = stripBom(file.text);
    const hadUtf8DecodeErrors = file.hadUtf8DecodeErrors === true;
    const originalEnding = detectLineEnding(rawContent);
    const mixedEndingWarning = hasMixedLineEndings(rawContent)
        ? `File had mixed line endings (CRLF and LF); this edit rewrote it uniformly as ${originalEnding === "\r\n" ? "CRLF" : "LF"}.`
        : undefined;
    const originalNormalized = normalizeToLF(rawContent);

    const resolved = resolveEditAnchors(toolEdits);

    const extraWarnings: string[] = [];

    function buildResult(parts: {
        result: string;
        resultWarnings?: string[];
        noopEdits?: EditPipelineResult["noopEdits"];
        firstChangedLine?: number;
        lastChangedLine?: number;
    }): EditPipelineResult {
        return {
            path,
            originalNormalized,
            originalContent: bom + rawContent,
            result: parts.result,
            bom,
            originalEnding,
            hadUtf8DecodeErrors,
            warnings: [
                ...(mixedEndingWarning && parts.result !== originalNormalized ? [mixedEndingWarning] : []),
                ...extraWarnings,
                ...(parts.resultWarnings ?? []),
            ],
            noopEdits: parts.noopEdits,
            firstChangedLine: parts.firstChangedLine,
            lastChangedLine: parts.lastChangedLine,
        };
    }

    // Stale anchors may be replayed against recent read snapshots below.
    let directResult: ReturnType<typeof applyHashlineEdits> | null = null;
    let primaryError: unknown = null;

    try {
        directResult = applyHashlineEdits(originalNormalized, resolved, signal);
    } catch (err: unknown) {
        primaryError = err;
    }

    if (primaryError !== null) {
        const primaryMessage = primaryError instanceof Error ? primaryError.message : "";
        const isStale = primaryMessage.startsWith("[E_STALE_ANCHOR]");
        const isRangeOob = primaryMessage.startsWith("[E_RANGE_OOB]");

        if (!isStale && !isRangeOob) {
            throw primaryError;
        }

        // Skip the live version; only historical reads can help recover stale anchors.
        const versions = getReadSnapshotVersions(absolutePath).filter((v) => v !== originalNormalized);

        if (versions.length === 0) {
            throw primaryError;
        }

        const recovered = recoverStaleEdits(originalNormalized, versions, resolved, primaryError, signal);
        extraWarnings.push(recovered.recoveryWarning);
        return buildResult({
            result: recovered.content,
            resultWarnings: recovered.warnings,
            noopEdits: recovered.noopEdits,
            firstChangedLine: recovered.firstChangedLine,
            lastChangedLine: recovered.lastChangedLine,
        });
    }

    const anchorResult = directResult!;
    return buildResult({
        result: anchorResult.content,
        resultWarnings: anchorResult.warnings,
        noopEdits: anchorResult.noopEdits,
        firstChangedLine: anchorResult.firstChangedLine,
        lastChangedLine: anchorResult.lastChangedLine,
    });
}

/** Collapse the diff but never hide warnings. */
function capDiffPreview(diff: string, expanded: boolean, theme: Theme, keyHint: KeybindingHints["keyHint"]): string {
    const lines = diff.split("\n");
    if (expanded || lines.length <= COLLAPSED_DIFF_LINES) {
        return diff;
    }
    const remaining = lines.length - COLLAPSED_DIFF_LINES;
    return [...lines.slice(0, COLLAPSED_DIFF_LINES), moreLines(theme, remaining, keyHint)].join("\n");
}

function buildEditToolDefinition(): EditToolDefinition {
    return {
        name: "edit",
        label: "Edit",
        description: EDIT_DESC,
        parameters: hashlineEditToolSchema,
        promptSnippet: EDIT_PROMPT_SNIPPET,
        promptGuidelines: EDIT_PROMPT_GUIDELINES,
        // Match pi's built-in tools.
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        prepareArguments: (args: unknown) => {
            const normalized = normalizeEditRequest(args);
            assertEditRequest(normalized);
            return normalized;
        },
        // Pi keeps the built-in call renderer; replace its result renderer to show
        // recovery warnings and no-op results that its diff-only view would hide.
        renderResult(result, { expanded, isPartial }, theme, context) {
            const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
            if (isPartial) {
                text.setText(theme.fg("warning", "Editing..."));
                return text;
            }

            // Match Pi's built-in success/error shell coloring.
            const callComponent = (context.state as { callComponent?: unknown }).callComponent;
            if (callComponent instanceof Box) {
                callComponent.setBgFn((value) => theme.bg(context.isError ? "toolErrorBg" : "toolSuccessBg", value));
            }

            const typed = result as {
                content?: Array<{ type: string; text?: string }>;
                details?: HashlineEditToolDetails;
            };
            const modelText = typed.content?.find((entry) => entry.type === "text")?.text;

            if (context.isError) {
                text.setText(modelText ? theme.fg("error", sanitizeOutput(modelText)) : "");
                return text;
            }

            const details = typed.details;
            const sections: string[] = [];
            if (details?.diff) {
                // Sanitize file content before renderDiff adds its own ANSI styling.
                sections.push(
                    capDiffPreview(renderDiff(sanitizeOutput(details.diff)), expanded, theme, context.keyHint),
                );
            }
            if (details?.diff && details.warnings.length > 0) {
                sections.push(
                    details.warnings.map((warning) => theme.fg("warning", sanitizeOutput(warning))).join("\n"),
                );
            }
            if (!details?.diff && modelText) {
                sections.push(details?.warnings.length ? theme.fg("warning", sanitizeOutput(modelText)) : modelText);
            }
            // No leading newline: the call block is a Box with its own bottom
            // padding, and adding one here doubles the gap above the diff.
            text.setText(sections.join("\n\n"));
            return text;
        },

        // Avoid wrapping Pi's own Box in another tool shell.
        renderShell: "self",

        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            const { path, edits } = params as EditRequestParams;
            const absolutePath = resolveToCwd(path, ctx.cwd);
            const mutationTargetPath = await resolveMutationTargetPath(absolutePath);
            return withFileMutationQueue(mutationTargetPath, async () => {
                throwIfAborted(signal);

                // Detect a repeated applied payload before stale-anchor validation
                // masks the duplication with E_STALE_ANCHOR.
                const appliedPayloadKey = JSON.stringify(edits);
                if (isDuplicateAppliedPayload(mutationTargetPath, appliedPayloadKey)) {
                    const snapshot = getReadSnapshot(mutationTargetPath);
                    if (snapshot !== null) {
                        const currentFile = await loadFileKindAndText(mutationTargetPath);
                        if (currentFile.kind === "text") {
                            const currentNormalized = normalizeToLF(stripBom(currentFile.text).text);
                            if (snapshot === currentNormalized) {
                                throw new Error(
                                    `[E_DUPLICATE_EDIT] This exact edit was already applied to ${path} by your previous edit call — the file already contains this change. Do NOT resend the same payload: that would duplicate the inserted lines. Re-read the file to see the current state before editing again.`,
                                );
                            }
                        }
                    }
                }

                const {
                    originalNormalized,
                    originalContent,
                    result,
                    bom,
                    originalEnding,
                    hadUtf8DecodeErrors,
                    warnings,
                    noopEdits,
                    firstChangedLine,
                    lastChangedLine,
                } = await executeEditPipeline({ path, edits }, mutationTargetPath, signal);

                if (originalNormalized === result) {
                    const { count, escalate } = recordNoopEdit(mutationTargetPath, appliedPayloadKey);
                    if (escalate) {
                        throw new Error(
                            `[E_NOOP_LOOP] Edit to ${path} was a byte-identical no-op ${count} times in a row. STOP re-sending this payload. Re-read the file — the content you are trying to write already exists, or your anchors point at the wrong lines.`,
                        );
                    }
                    return buildNoopResponse({
                        path,
                        noopEdits,
                        warnings,
                    });
                }

                if (hadUtf8DecodeErrors) {
                    warnings.push("Non-UTF-8 bytes were shown as U+FFFD; this edit rewrote the file as UTF-8.");
                }

                throwIfAborted(signal);
                await writeFileAtomically(mutationTargetPath, bom + restoreLineEndings(result, originalEnding), {
                    alreadyResolved: true,
                    expectedContent: originalContent,
                });
                recordAppliedEdit(mutationTargetPath, appliedPayloadKey);

                // Keep response anchors mergeable after later external changes.
                rememberReadSnapshot(mutationTargetPath, result);

                const editMeta: EditMeta = {
                    firstChangedLine,
                    lastChangedLine,
                };

                return buildChangedResponse({
                    originalNormalized,
                    result,
                    warnings,
                    editMeta,
                });
            });
        },
    };
}

export function registerEditTool(pi: ExtensionAPI): void {
    pi.registerTool(buildEditToolDefinition());
}
