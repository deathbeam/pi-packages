# [@deathbeam/pi-context](https://www.npmjs.com/package/@deathbeam/pi-context)

Keep the context small: rewrite bash commands through [RTK](https://github.com/rtk-ai/rtk) when `rtk` is in `PATH`, prune tool results that a later call made stale, and compact with a cheaper model.
Use the `/gain` command to see the tokens saved.

## Installation

```sh
# Choose one:
pi install npm:@deathbeam/pi-context             # this package
pi install git:github.com/deathbeam/pi-packages  # all my packages
```

## Configuration

Optional `context` settings live in `~/.pi/agent/settings.json` or `.pi/settings.json`:

```json
{
    "context": {
        "compaction": "anthropic/claude-haiku-4-5:low"
    }
}
```

- `compaction` is a `provider/model-id` string with an optional `:<thinking>` suffix, used as the compaction model.

## Environment

`PI_CACHE_RETENTION` picks the prompt-cache tier that gates pruning. Set it to `long` for models with an extended cache lifetime; anything else, including unset, uses the `short` tier.

```sh
PI_CACHE_RETENTION=long pi
```

## Development

From the repo root:

```sh
npm install
npm test -- packages/pi-context
pi install ./packages/pi-context
```
