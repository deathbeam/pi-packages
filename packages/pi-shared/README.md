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

### Tokens

- `formatTokens(count: number): string` — a token count the way pi's footer writes it: `999`, `1.2k`, `200k`, `1.5M`, `12M`, then billions with one decimal: `5.7B`.
- `formatCost(cost: number): string` — a dollar amount for a table cell: `$0.00`, four decimals under a cent (`$0.0042`), two decimals under `$100`, whole dollars with group marks above.

### Views

- `moreLines(theme: Theme, hidden: number, keyHint: KeybindingHints["keyHint"]): string` — pi's own `... (n more lines, to expand)` hint.
- `capLines<T>(lines: readonly T[], maxLines: number): { shown: T[]; hidden: number }` — a preview and the count it hid.
- `hardBreaks(text: string): string` — turns each lone newline into a markdown hard break, outside fences, list items and headings.
- `markdownRows(text: string, width: number): string[]` — markdown rendered to trimmed rows at a width.
- `cappedRows(body: (width: number) => readonly string[], maxLines: number, theme: Theme, keyHint: KeybindingHints["keyHint"]): Component` — a body capped to `maxLines` rows with the expand hint under it.
- `callRenderer(toolName: string, identity: (args, theme) => string, body?: (args, theme) => string, maxLines = 10)` — the renderCall a tool family shares: bold name and identity over the capped markdown body.
- `formatSearchCall(theme: Theme, toolName: string, query: string | undefined, options: readonly (readonly [string, string | undefined])[]): string` — the call line of a search tool: name, quoted query, then ` label value` per present option.

### Provider catalogs

- `catalogRefresh<T>(options: { fallback: () => T[]; fetch: (apiKey: string | undefined, signal: AbortSignal) => Promise<T[] | undefined>; persist?: (models: T[]) => T[] }): (context: RefreshContext) => Promise<T[]>` — the `refreshModels` body a catalog provider registers: pi's persisted catalog, the fallback, then one network fetch published for the next session; a fetch that returns `undefined` (no api key yet) publishes nothing.
