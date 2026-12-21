# @deathbeam/pi-shared

`@deathbeam/pi-shared` is a plain TypeScript library, not a pi package: the pi extensions in this repository depend on it instead of each keeping its own copy of the same small helpers. It is stateless, so every consumer gets its own module instance and nothing is shared between them in memory, and it renders through pi's own components, so `@earendil-works/pi-tui` and `@earendil-works/pi-coding-agent` are `peerDependencies` that pi supplies at runtime. It ships TypeScript source and has no build step.

## API

### Args

- `argText(value: unknown): string` — a model's arg as trimmed text, `""` for the literal `"null"` a strict model sends for an omitted optional.
- `callArg(value: unknown): string | undefined` — a number or string arg as text, `undefined` for absent, empty and the literal `"null"`.
- `dropNullOptionals<T extends object>(params: T, keys: readonly string[]): T` — drops the optionals a strict model sent as `null`, `"null"` or `["null"]`, in place, and returns the same object.

### Tool result text

- `textParts(content: unknown): string[]` — the text parts of a tool result's content, in order.
- `resultText(result: { content: unknown }): string` — a tool result's text as one newline-joined string.
- `sanitizeOutput(text: string): string` — captured command output made safe to render: escape sequences and control characters are removed, so only text, tabs and newlines stay.
- `capText(text: string, options?: { maxLines?: number; maxBytes?: number; saveAs?: string }): { text: string; note?: string }` — the head of `text` that fits pi's limits (its defaults when omitted); `note` reports the hidden line and byte counts and, with `saveAs`, the temp file (`<saveAs>-<random>.txt`) holding the full text.

### Tokens

- `formatTokens(count: number): string` — a token count the way pi's footer writes it: `999`, `1.2k`, `200k`, `1.5M`, `12M`, then billions with one decimal: `5.7B`.
- `formatCost(cost: number): string` — a dollar amount for a table cell: `$0.00`, four decimals under a cent (`$0.0042`), two decimals under `$100`, whole dollars with group marks above.

### Views

- `moreLines(theme: Theme, hidden: number, keyHint: KeybindingHints["keyHint"]): string` — pi's own `... (n more lines, to expand)` hint.
- `capLines<T>(lines: readonly T[], maxLines: number): { shown: T[]; hidden: number }` — a preview and the count it hid.
- `hardBreaks(text: string): string` — turns each lone newline into a markdown hard break, outside fences, list items and headings.
- `markdownRows(text: string, width: number, color?: (text: string) => string): string[]` — markdown rendered to trimmed rows at a width; `color` styles the plain text.
- `cappedRows(body: (width: number) => readonly string[], maxLines: number, theme: Theme, keyHint: KeybindingHints["keyHint"]): Component` — a body capped to `maxLines` rows with the expand hint under it.
- `callRenderer(toolName: string, identity: (args, theme, context) => string, body?: (args, theme, context) => string, maxLines = COLLAPSED_LINES)` — the renderCall a tool family shares: bold name and identity over the capped markdown body; both callbacks receive the render context (`expanded`, `keyHint`, `cwd`).
- `formatSearchCall(theme: Theme, toolName: string, query: string | undefined, options: readonly (readonly [string, string | undefined])[]): string` — the call line of a search tool: name, quoted query, then ` label value` per present option.
- `STATUS_STYLE` — one `{ glyph, color }` pair per status (`running`, `done`, `failed`, `interrupted`, `cancelled`, `pending`, `in_progress`, `completed`, `blocked`), shared by pi-delegate's jobs and pi-plan's tasks.
- `COLLAPSED_LINES = 10` — rows a collapsed tool result shows before the expand hint; `callRenderer`'s default cap.

### Provider catalogs

- `catalogRefresh<T>(options: { fallback: () => T[]; fetch: (apiKey: string | undefined, signal: AbortSignal) => Promise<T[] | undefined>; persist?: (models: T[]) => T[] }): (context: RefreshContext) => Promise<T[]>` — the `refreshModels` body a catalog provider registers: pi's persisted catalog, the fallback, then one network fetch published for the next session; a fetch that returns `undefined` (no api key yet) publishes nothing.
- `fetchModelList<T>(url: string, label: string, options: { apiKey?: string; signal: AbortSignal; timeoutMs?: number }): Promise<T[]>` — one `{ data: [...] }` catalog page: `Accept: application/json`, an Authorization bearer only with a key, and the caller's signal combined with a timeout (15s by default). Throws `${label} failed: ${status} ${body}` on a non-OK response and `${label} has no data array` when `data` is not an array.
- `providerPersist<T extends { api?: string; baseUrl?: string }>(providerId: string, api: string, baseUrl: string): (models: T[]) => T[]` — the `persist` mapper for `catalogRefresh`: stamps the provider on every model and defaults `api`/`baseUrl` where a model has none.
- `OPENAI_COMPAT` — the shared OpenAI-compatible compat fields (`supportsStore: false`, `supportsDeveloperRole: false`, `supportsUsageInStreaming: true`, `supportsStrictMode: false`, `maxTokensField: "max_tokens"`); callers add their own `supportsReasoningEffort`.
- `perSession(create: () => string): (key: string | undefined) => string` — one lazily created id per key, kept for the process.
- `payloadHook(options: { onPayload?: (payload: any, model: any) => unknown | Promise<unknown> } | undefined, transform: (payload: any) => any): (payload: any, model: any) => Promise<any>` — an `onPayload` that runs pi's hook first, keeps its result (the original payload when it returns `undefined`), then applies `transform`.

### Paths

- `resolveToCwd(filePath: string, cwd: string): string` — a model-supplied path against `cwd`: unicode spaces normalise to plain spaces, one leading `@` drops, a valid `file://` URL converts (an invalid one stays a plain path), and `~` expands to the home directory.
- `sessionRoot(sessionManager: { getSessionDir(): string }): string` — the scan root for a session manager's transcripts: the parent of the encoded-cwd session dir under pi's default layout, the session dir itself for a custom one, and `""` when there is no session dir (`--no-session`).

### JSONL

- `jsonlLines(file: string, options?: { maxLineBytes?: number; highWaterMark?: number; onOversized?: () => void }): AsyncGenerator<string>` — a file's LF-only lines (readline also splits literal U+2028/U+2029 inside JSON strings, so it is not used): a trailing `\r` is stripped, a final line without a newline is yielded when non-empty, and a line over `maxLineBytes` (16MiB by default; chunks are 64KiB by default) is skipped and reported through `onOversized`. Read errors reject the iteration, and breaking out of the `for await` closes the stream.
