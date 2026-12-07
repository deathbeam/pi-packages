import { authHeaders, post, request, type GeneratedMedia } from "./generate.ts";

export type SpeechOptions = {
    provider: string;
    id: string;
    baseUrl: string;
    apiKey?: string;
    headers?: Record<string, string | null>;
    input: string;
    voice?: string;
    format?: string;
    speed?: number;
    signal?: AbortSignal;
};

const FORMATS: Record<string, string> = {
    mp3: "audio/mpeg",
    wav: "audio/wav",
    opus: "audio/ogg",
    flac: "audio/flac",
    aac: "audio/aac",
    pcm: "audio/pcm",
};

export async function generateSpeech(options: SpeechOptions): Promise<GeneratedMedia> {
    const format = options.format ?? "mp3";
    const mimeType = FORMATS[format];
    if (!mimeType) {
        throw new Error(`Unsupported audio format "${format}"; use one of ${Object.keys(FORMATS).join(", ")}`);
    }
    const headers = { ...authHeaders(options), "Content-Type": "application/json" };
    if (options.provider === "mistral") {
        const json: any = await post(
            // pi's mistral baseUrl carries no version; chat requests append v1/ themselves.
            `${options.baseUrl.replace(/\/+$/, "")}/v1/audio/speech`,
            headers,
            JSON.stringify({
                model: options.id,
                input: options.input,
                voice_id: options.voice ?? "gb_jane_neutral",
                response_format: format,
            }),
            options.signal,
        );
        if (typeof json?.audio_data !== "string" || !json.audio_data) {
            throw new Error(`Mistral returned no audio data: ${JSON.stringify(json).slice(0, 300)}`);
        }
        return { data: json.audio_data, mimeType };
    }
    // OpenAI, LiteLLM, Kokoro, speaches and OpenRouter answer with raw audio bytes, not JSON.
    const response = await request(
        `${options.baseUrl}/audio/speech`,
        headers,
        JSON.stringify({
            model: options.id,
            input: options.input,
            voice: options.voice ?? "alloy",
            response_format: format,
            ...(options.speed ? { speed: options.speed } : {}),
        }),
        options.signal,
    );
    return { data: Buffer.from(await response.arrayBuffer()).toString("base64"), mimeType };
}
