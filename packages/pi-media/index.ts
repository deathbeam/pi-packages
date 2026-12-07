import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, KeybindingHints, Theme } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Markdown, Spacer, TruncatedText, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { checkOutputPath, saveMedia, splitModel, writeMedia } from "./src/generate.ts";
import { generateImages, imageKey, readInputImage } from "./src/images.ts";
import { generateSpeech } from "./src/speech.ts";

export type MediaSettings = {
    vision?: string;
    generateImage?: string;
    generateSpeech?: string;
    outputDir?: string;
};

const COLLAPSED_LINES = 10;
const OMITTED_NOTE = "[Current model does not support images. The image will be omitted from this request.]";

const VISION_PROMPT = [
    "You are the eyes of a coding agent that cannot see this image.",
    "Describe it exhaustively and factually so the agent can act without seeing it:",
    "transcribe all text and code verbatim, describe the UI or document layout (elements, arrangement, colors),",
    "and quote any error messages exactly. Reply with the description only, no preamble.",
].join(" ");

// Descriptions are cached by a hash of the image data, so each image is described once per process.
const descriptions = new Map<string, Promise<string>>();
let warnedNotVision = false;

export function mediaSettings(settings: object): MediaSettings {
    const media = (settings as { media?: unknown }).media;
    if (!media || typeof media !== "object") return {};
    const { vision, generateImage, generateSpeech, outputDir } = media as Record<string, unknown>;
    return {
        ...(typeof vision === "string" && vision ? { vision } : {}),
        ...(typeof generateImage === "string" && generateImage ? { generateImage } : {}),
        ...(typeof generateSpeech === "string" && generateSpeech ? { generateSpeech } : {}),
        ...(typeof outputDir === "string" && outputDir ? { outputDir } : {}),
    };
}

function describeImage(ctx: ExtensionContext, model: Model<Api>, block: ImageContent): Promise<string> {
    const key = imageKey(block);
    let description = descriptions.get(key);
    if (!description) {
        description = ctx.modelRegistry
            .streamSimple(
                model,
                { systemPrompt: VISION_PROMPT, messages: [{ role: "user", content: [block], timestamp: Date.now() }] },
                { signal: ctx.signal, sessionId: ctx.sessionManager.getSessionId() },
            )
            .result()
            .then((result) => {
                if (result.stopReason === "error") throw new Error(result.errorMessage || "the vision model failed");
                const text = result.content
                    .flatMap((block) => (block.type === "text" ? [block.text] : []))
                    .join("\n")
                    .trim();
                if (!text)
                    throw new Error(`the vision model returned no description (stopReason: ${result.stopReason})`);
                return text;
            })
            .catch((error: unknown) => {
                descriptions.delete(key);
                throw error;
            });
        descriptions.set(key, description);
    }
    return description;
}

/** Markdown joins single-newline lines into one paragraph, so each such break becomes a hard one. */
export function hardBreaks(text: string): string {
    const lines = text.split("\n");
    let fenced = false;
    return lines
        .map((line, index) => {
            const fence = /^\s*(```|~~~)/.test(line);
            const block = fenced || fence || /^\s*([-*+]|\d+\.)\s/.test(line) || /^\s*#/.test(line);
            if (fence) fenced = !fenced;
            return block || !lines[index + 1] ? line : `${line}  `;
        })
        .join("\n");
}

/** pi's built-in expand hint; callers place it on its own row, so it carries no leading newline. */
function moreLines(theme: Theme, hidden: number, keyHint: KeybindingHints["keyHint"]): string {
    return `${theme.fg("muted", `... (${hidden} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

export function markdownRows(text: string, width: number): string[] {
    return new Markdown(hardBreaks(text), 0, 0, getMarkdownTheme())
        .render(Math.max(1, width))
        .map((line) => line.trimEnd());
}

function capLines<T>(lines: readonly T[], max: number): { shown: T[]; hidden: number } {
    return { shown: lines.slice(0, max), hidden: Math.max(0, lines.length - max) };
}

/** Rows that depend on nothing but the width: pi renders every component every frame, so compute them once. */
function widthMemo(rows: (width: number) => string[]): Component {
    let memo: { width: number; lines: string[] } | undefined;
    return {
        render: (width) => {
            if (memo?.width !== width) memo = { width, lines: rows(width) };
            return memo.lines;
        },
        invalidate() {
            memo = undefined;
        },
    };
}

function imageContentOf(message: unknown): any[] | undefined {
    const record = message as { role?: unknown; content?: any };
    if (record.role !== "user" && record.role !== "toolResult") return undefined;
    if (!Array.isArray(record.content)) return undefined;
    return record.content.some((block) => block?.type === "image") ? record.content : undefined;
}

/** Strict models send literal "null" for the optionals they omit; pi rejects it for numbers but passes it through for strings, so drop it here. */
function dropNulls(params: Record<string, unknown>, keys: string[]): void {
    for (const key of keys) {
        const value = params[key];
        // pi coerces a bare "null" for an array param into ["null"] before execute runs.
        if (value === null || value === "null" || (Array.isArray(value) && value.length === 1 && value[0] === "null"))
            delete params[key];
    }
}

/** Resolves a configured "provider/model-id" to the endpoint and credentials both generators take. */
async function resolveModel(ctx: ExtensionContext, value: string) {
    const { provider, id } = splitModel(value);
    const providerModel = ctx.modelRegistry.getAll().find((model) => model.provider === provider);
    if (!providerModel) {
        throw new Error(`Provider "${provider}" is not known to pi; no model is registered for it.`);
    }
    // Registered providers (e.g. inferhub) can set a per-provider baseUrl/api; a provider's first model may use a different one.
    const providerConfig = ctx.modelRegistry.getRegisteredProviderConfig(provider);
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(providerModel);
    if (!auth.ok) throw new Error(auth.error);
    return {
        provider,
        id,
        api: providerConfig?.api ?? providerModel.api,
        baseUrl: auth.baseUrl ?? providerConfig?.baseUrl ?? providerModel.baseUrl,
        apiKey: auth.apiKey,
        headers: auth.headers,
    };
}

/** A tool whose model is unset can only fail, so it is kept out of the model's tool list; configured ones keep the user's own tool choices. */
function deactivateUnconfigured(pi: ExtensionAPI): void {
    const settings = mediaSettings(pi.getSettings());
    const unconfigured = [
        ...(settings.generateImage ? [] : ["image_generate"]),
        ...(settings.generateSpeech ? [] : ["speech_generate"]),
    ];
    if (unconfigured.length > 0) pi.setActiveTools(pi.getActiveTools().filter((name) => !unconfigured.includes(name)));
}

export default function (pi: ExtensionAPI) {
    pi.on("session_start", () => {
        warnedNotVision = false;
        deactivateUnconfigured(pi);
    });

    pi.on("context", async (event, ctx) => {
        // The hook runs on every LLM call; bail before touching settings when the model already sees images.
        if (ctx.model?.input.includes("image")) return;
        const settings = mediaSettings(pi.getSettings());
        if (!settings.vision) return;

        if (!event.messages.some((message) => imageContentOf(message) !== undefined)) return;

        let model: Model<Api> | undefined;
        try {
            const { provider, id } = splitModel(settings.vision);
            model = ctx.modelRegistry.find(provider, id);
        } catch {
            model = undefined;
        }
        if (!model) {
            ctx.ui.notify(
                `media.vision "${settings.vision}" does not resolve to a known model; images pass through undescribed`,
                "warning",
            );
            return;
        }
        if (!model.input.includes("image")) {
            if (!warnedNotVision) {
                warnedNotVision = true;
                ctx.ui.notify(
                    `media.vision "${settings.vision}" cannot see images; images pass through undescribed`,
                    "warning",
                );
            }
            return;
        }

        const messages = await Promise.all(
            event.messages.map(async (message) => {
                const content = imageContentOf(message);
                if (!content) return message;
                const next = await Promise.all(
                    content.map(async (block) => {
                        const typed = block as { type?: unknown; text?: unknown };
                        if (typed.type === "image") {
                            const description = await describeImage(ctx, model, block as ImageContent).catch(
                                (error: unknown) => {
                                    ctx.ui.notify(
                                        `Describing an image with ${settings.vision} failed: ${error instanceof Error ? error.message : String(error)}`,
                                        "error",
                                    );
                                    return "unavailable";
                                },
                            );
                            return { type: "text", text: `[Image description: ${description}]` };
                        }
                        if (typed.type === "text" && typeof typed.text === "string") {
                            const text = typed.text.replaceAll(OMITTED_NOTE, "").trim();
                            return text ? { type: "text", text } : null;
                        }
                        return block;
                    }),
                );
                return { ...message, content: next.filter((block) => block !== null) };
            }),
        );
        return { messages };
    });

    pi.registerTool({
        name: "image_generate",
        defaultActive: Boolean(mediaSettings(pi.getSettings()).generateImage),
        label: "Image generate",
        description:
            "Generate images from a text prompt, or edit input images. Input images are file paths inside the working " +
            "directory. Returns the generated images as attachments and saves them under the configured output " +
            "directory. For bitmap assets only; icons, logos and diagrams belong in SVG or CSS.",
        promptSnippet: "Generate or edit images from a prompt",
        promptGuidelines: [
            "Use image_generate only for bitmap assets (photos, illustrations, textures, mockups); write icons, logos and diagrams as SVG or CSS.",
            "To edit an existing image with image_generate, pass it in `image` and state what to change and what to keep unchanged, and repeat that on every iteration.",
            "Quote any in-image text verbatim in the image_generate prompt, keep its exact capitalization, and say how many times it appears.",
            "Make one image_generate call per distinct asset.",
            "Show image_generate results inline using the returned `![alt](path)` lines.",
        ],
        parameters: Type.Object({
            prompt: Type.String({ description: "What to generate, or how to edit the input images." }),
            image: Type.Optional(
                Type.Array(Type.String(), {
                    description: "Input image file paths inside the working directory, for edits or reference.",
                }),
            ),
            size: Type.Optional(
                Type.String({
                    description: 'Optional size hint, e.g. "1024x1024". Ignored by providers without a size knob.',
                }),
            ),
            path: Type.Optional(
                Type.String({
                    description:
                        "Output image file path inside the working directory. Defaults to a generated name in the media output directory.",
                }),
            ),
        }),
        async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
            const params = { ...rawParams } as typeof rawParams & Record<string, unknown>;
            dropNulls(params, ["image", "size", "path"]);
            const settings = mediaSettings(pi.getSettings());
            if (!settings.generateImage) {
                throw new Error(
                    'Set "media.generateImage" to "provider/model-id" in .pi/settings.json to use image_generate.',
                );
            }
            const model = await resolveModel(ctx, settings.generateImage);
            // Check the output path before the paid request, so a rejected path costs nothing.
            if (params.path) checkOutputPath(ctx.cwd, params.path);

            const images = (params.image ?? []).map((path) => readInputImage(ctx.cwd, path));
            const generated = await generateImages({
                ...model,
                prompt: params.prompt,
                size: params.size,
                images,
                signal,
            });
            if (params.path && generated.length > 1) {
                throw new Error(`image_generate returned ${generated.length} images; "path" needs exactly one`);
            }
            const paths = params.path
                ? [writeMedia(ctx.cwd, params.path, generated[0])]
                : saveMedia(ctx.cwd, settings.outputDir ?? ".pi/media", generated, "image");
            return {
                content: [
                    { type: "text", text: paths.map((path) => `![generated image](${path})`).join("\n") },
                    ...generated.map((image) => ({
                        type: "image" as const,
                        data: image.data,
                        mimeType: image.mimeType,
                    })),
                ],
                details: { paths },
            };
        },
        renderCall(args, theme, context) {
            const model = mediaSettings(pi.getSettings()).generateImage;
            const prompt = String(args?.prompt ?? "").trim();
            const container = new Container();
            container.addChild(
                new TruncatedText(
                    `${theme.fg("toolTitle", theme.bold("image_generate"))}${model ? ` ${theme.fg("muted", model)}` : ""}`,
                ),
            );
            if (!prompt) return container;
            container.addChild(new Spacer(1));
            container.addChild(
                widthMemo((width) => {
                    // Wrapping turns one long line into many rows, so the cap counts rendered rows.
                    const { shown, hidden } = capLines(
                        markdownRows(prompt, width),
                        context.expanded ? Infinity : COLLAPSED_LINES,
                    );
                    return hidden
                        ? [...shown, truncateToWidth(moreLines(theme, hidden, context.keyHint), width)]
                        : shown;
                }),
            );
            return container;
        },
    });

    pi.registerTool({
        name: "speech_generate",
        defaultActive: Boolean(mediaSettings(pi.getSettings()).generateSpeech),
        label: "Speech generate",
        description: "Turn text into an audio file with the configured speech model. Returns the saved path.",
        promptSnippet: "Turn text into a speech audio file",
        parameters: Type.Object({
            input: Type.String({ description: "The text to speak." }),
            voice: Type.Optional(
                Type.String({ description: 'Provider-specific voice id, e.g. "alloy" or "gb_jane_neutral".' }),
            ),
            format: Type.Optional(
                Type.String({ description: "Audio format: mp3, wav, opus, flac, aac or pcm. Defaults to mp3." }),
            ),
            speed: Type.Optional(Type.Number({ description: "Speaking speed multiplier, 1 is normal." })),
            path: Type.Optional(
                Type.String({
                    description:
                        "Output audio file path inside the working directory. Defaults to a generated name in the media output directory.",
                }),
            ),
        }),
        async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
            const params = { ...rawParams } as typeof rawParams & Record<string, unknown>;
            dropNulls(params, ["voice", "format", "path"]);
            const settings = mediaSettings(pi.getSettings());
            if (!settings.generateSpeech) {
                throw new Error(
                    'Set "media.generateSpeech" to "provider/model-id" in .pi/settings.json to use speech_generate.',
                );
            }
            const model = await resolveModel(ctx, settings.generateSpeech);
            if (params.path) checkOutputPath(ctx.cwd, params.path);
            const audio = await generateSpeech({
                ...model,
                input: params.input,
                voice: params.voice,
                format: params.format,
                speed: params.speed,
                signal,
            });
            const path = params.path
                ? writeMedia(ctx.cwd, params.path, audio)
                : saveMedia(ctx.cwd, settings.outputDir ?? ".pi/media", [audio], "audio")[0];
            return { content: [{ type: "text", text: `Saved audio: ${path}` }], details: { paths: [path] } };
        },
    });
}
