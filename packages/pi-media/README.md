# [@deathbeam/pi-media](https://www.npmjs.com/package/@deathbeam/pi-media)

Describe images for models that cannot see them, and generate images or speech with the `image_generate` and
`speech_generate` tools.

## Installation

```sh
# Choose one:
pi install npm:@deathbeam/pi-media               # this package
pi install git:github.com/deathbeam/pi-packages  # all my packages
```

## Configuration

Optional `media` settings live in `~/.pi/agent/settings.json` or `.pi/settings.json`:

```json
{
    "media": {
        "vision": "anthropic/claude-haiku-4-5",
        "generateImage": "openai/gpt-image-2.5-flare",
        "generateSpeech": "mistral/voxtral-mini-tts-3-0",
        "outputDir": ".pi/media"
    }
}
```

- `vision` is the `provider/model-id` used to describe images when the current model cannot see them. Images stay
  undescribed when unset.
- `generateImage` is the `provider/model-id` used by `image_generate`: any image model registered with pi, whatever provider
  serves it, or an unregistered id served by its provider's image endpoint (OpenAI-compatible, Google, or OpenRouter). The
  tool is available only when set.
- `generateSpeech` is the `provider/model-id` used by `speech_generate`: any provider serving the OpenAI speech
  API (OpenAI, LiteLLM, Kokoro, speaches, OpenRouter), or `mistral`. The tool is available only when set.
- `outputDir` is where generated files are saved. Defaults to `.pi/media`.

## Tools

| Tool              | What                                          | Key params                                                                   |
| ----------------- | --------------------------------------------- | ---------------------------------------------------------------------------- |
| `image_generate`  | Generates images from a prompt, or edits them | `prompt`, `image[]` (input files), `size`, `path`                            |
| `speech_generate` | Reads text aloud into an audio file           | `input`, `voice`, `format` (mp3, wav, opus, flac, aac, pcm), `speed`, `path` |

Files land under `outputDir` unless `path` names a file inside the working directory. `size` reaches providers that accept
one.

## Development

From the repo root:

```sh
npm install
npm test -- packages/pi-media
pi install ./packages/pi-media
```
