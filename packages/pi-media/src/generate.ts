import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export type GeneratedMedia = { data: string; mimeType: string };

export function splitModel(value: string): { provider: string; id: string } {
    const separator = value.indexOf("/");
    if (separator <= 0 || separator === value.length - 1) {
        throw new Error(`Model "${value}" must be "provider/model-id"`);
    }
    return { provider: value.slice(0, separator), id: value.slice(separator + 1) };
}

export async function request(
    url: string,
    headers: Record<string, string>,
    body: string | FormData,
    signal?: AbortSignal,
): Promise<Response> {
    const response = await fetch(url, { method: "POST", headers, body, signal: signal ?? null });
    if (!response.ok) {
        throw new Error(`Media request failed: ${response.status} ${(await response.text()).slice(0, 500)}`);
    }
    return response;
}

export async function post(
    url: string,
    headers: Record<string, string>,
    body: string | FormData,
    signal?: AbortSignal,
): Promise<any> {
    return (await request(url, headers, body, signal)).json();
}

export function authHeaders(
    options: { apiKey?: string; headers?: Record<string, string | null> },
    google = false,
): Record<string, string> {
    const headers: Record<string, string> = {};
    // Google authenticates with x-goog-api-key; a Bearer key would be rejected.
    if (options.apiKey)
        headers[google ? "x-goog-api-key" : "Authorization"] = google ? options.apiKey : `Bearer ${options.apiKey}`;
    for (const [key, value] of Object.entries(options.headers ?? {})) {
        if (typeof value === "string") headers[key] = value;
    }
    return headers;
}

export function saveMedia(cwd: string, outputDir: string, items: GeneratedMedia[], prefix: string): string[] {
    const dir = resolve(cwd, outputDir);
    mkdirSync(dir, { recursive: true });
    const stamp = Date.now();
    const suffix = randomUUID().slice(0, 8);
    return items.map((item, index) => {
        const file = join(dir, `${prefix}-${stamp}-${index + 1}-${suffix}.${extFor(item.mimeType)}`);
        writeFileSync(file, Buffer.from(item.data, "base64"));
        return relative(cwd, file);
    });
}

/** Resolves a caller-chosen output file and confirms it stays inside the working directory. */
export function checkOutputPath(cwd: string, path: string): string {
    const root = realpathSync(cwd);
    const file = resolve(root, path);
    let existing = file;
    while (!existsSync(existing)) existing = dirname(existing);
    // Trust boundary: the nearest existing ancestor (a symlinked dir or file among them) must stay inside the working directory.
    const resolved = realpathSync(existing);
    if (resolved !== root && !resolved.startsWith(root + sep)) {
        throw new Error(`Output path "${path}" must stay inside the working directory`);
    }
    return file;
}

export function writeMedia(cwd: string, path: string, item: GeneratedMedia): string {
    const file = checkOutputPath(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from(item.data, "base64"));
    return relative(realpathSync(cwd), file);
}

export function extFor(mimeType: string): string {
    const ext = mimeType.split("/")[1] ?? "";
    // jpg and mp3 are the suffixes files and players expect; the subtypes are jpeg and mpeg.
    if (ext === "jpeg") return "jpg";
    if (ext === "mpeg") return "mp3";
    return ext || "png";
}
