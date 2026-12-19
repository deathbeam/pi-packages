# pi-packages

Monorepo of pi extensions. Each `packages/<name>/` is published to npm on its own.

## Layout

- `index.ts` is the extension entry and the only file `pi.extensions` names. Put code in `src/` once it outgrows one file.
- List every shipped path in `package.json` `files`. Add `src`, `prompts` or `agents` there when you create them; `test` stays unpublished.
- A helper with two or more callers lives in `packages/pi-shared`: a plain library, not a pi package (no `pi` key, stateless, pi packages as `peerDependencies`), imported through `dependencies` at `">=<version>"`, where the floor is the pi-shared version that added the newest helper or behaviour the importer uses. Raise the floor in the same change: npm keeps an installed pi-shared that still satisfies the range. A breaking change there is a major bump plus a release of every importer in the same publish run; `publish.sh` publishes it first.
- Add a new package's `index.ts` to the root `package.json` `pi.extensions` too.
- Each package README says what the package does and documents its config and env vars. Keep it current with user-visible changes; leave tool parameters and internals out, since the model already sees the tool schema.

## Commands

`npm test` runs vitest over every package, `npm test -- packages/<name>` runs one, `npm run check` for `tsc --noEmit` (tests included), `npm run format` for prettier. There is no build: Node >= 22.19 strips types, and the published artifact is the TypeScript source.

## Tests

- Tests live in `packages/<name>/test/<area>.test.ts`, one file per feature area (`render`, `search`, ...). A package with a single file names it after the package without the `pi-` prefix (`usage.test.ts`). Shared fixtures go in `test/helpers.ts`. Import `describe`/`it` from `vitest`; assert with `node:assert/strict`.
- Call the default export with a hand-written stub of the ExtensionAPI methods the code uses, e.g. `{ registerTool: (t) => (tools[t.name] = t) }`. Add a stub member when the code starts calling a new one.
- Call `initTheme()` before exercising a renderer: the theme is a global singleton.
- Restore globals you replace (`fetch`, env vars, temp dirs) in `afterEach`/`afterAll`.
- Relative imports carry the `.ts` extension so plain Node can load them. pi-hashline is the exception: extensionless imports, which vitest resolves.

## Code

- Order in every file: imports, types, constants, helpers, default export.
- Named helpers are `function` declarations; inline callbacks stay arrows.
- Comments explain a non-obvious why. No comment that restates the code or narrates a change. Mark a deliberate limit `// shortcut: <limit>, <when to upgrade>`.

## pi dependencies

- `@earendil-works/pi-*` are `peerDependencies` at `"*"`, listed only for what the package imports at runtime: a package that imports `pi-tui` lists it.
- `typebox` is imported but never declared; pi supplies its copy. Declaring it installs a second one.

## Tools

- A strict model sends the literal string `"null"` for optionals it omits. pi drops `null` itself and rejects `"null"` for a number, boolean or enum optional before `execute`, so only a string optional needs the drop, and an array optional can arrive as `["null"]` (see `dropNullOptionals` in pi-shared). Required params keep their value: `grep` with `pattern: "null"` searches for that text.
- `content` is what the model reads; `details` is what the renderer reads. Render from `details` and keep `content` stable.
- Reuse pi's rendering. pi resolves `renderCall` and `renderResult` per slot: omit `renderCall` for the default `name key=value` line, omit `renderResult` for text with a 10-line cap, the expand hint and error styling. Write a renderer only for a genuinely custom view.
- Overriding a built-in tool name (pi-hashline's `read`/`grep`/`edit`) inherits the built-in renderer for any slot you omit.
- `formatToolCallWithArgs` and `getTextOutput` are not exported. Usable: `getMarkdownTheme`, `truncateToVisualLines`, `context.keyHint` for hints, and `rawKeyHint` outside a render context.
- A "more lines" hint must match pi's string exactly: `` `${theme.fg("muted", `... (${n} more lines,`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}` ``.

## Publishing

Bump `version` in the package's `package.json` in the same change and run `npm install` so `package-lock.json` follows. `publish.sh` skips versions already on npm, so an unbumped fix never ships.
