# [@deathbeam/pi-retry](https://www.npmjs.com/package/@deathbeam/pi-retry)

Makes pi's built-in retry cover every transient provider error, not only the ones it already knows. Permanent errors such as a bad API key or an unknown model still fail right away.

## Installation

```sh
# Choose one:
pi install npm:@deathbeam/pi-retry               # this package
pi install git:github.com/deathbeam/pi-packages  # all my packages
```

## Configuration

Attempts and backoff come from pi's own `retry` settings.
