# [@deathbeam/pi-review](https://www.npmjs.com/package/@deathbeam/pi-review)

Adds a `/review` command that opens [tuicr](https://github.com/agavra/tuicr) on your changes. Leave comments, press `y` to export, and pi gets them as a message. pi deletes each comment once it has handled it, so the next `/review` does not resend it.

## Installation

```sh
# Choose one:
pi install npm:@deathbeam/pi-review              # this package
pi install git:github.com/deathbeam/pi-packages  # all my packages
```

`tuicr` must be on your `PATH`.

## Usage

| Command                | Reviews                                                       |
| ---------------------- | ------------------------------------------------------------- |
| `/review`              | the working tree                                              |
| `/review base`         | everything since the default branch, plus the working tree    |
| `/review <ref>`        | everything since `<ref>`, plus the working tree               |
| `/review A..B`         | that commit range, plus the working tree                      |
| `/review pr [number]`  | a pull request                                                |
| `/review <args>`       | anything else goes to tuicr as is, e.g. `-r A..B` or `-p src` |
| `/review <dir> [args]` | another working directory, with the same arguments            |

Typing `/review ` lists directories from recent tool calls in the session. Pick one, or pass it first (quote paths with spaces). Relative directories need `./` or `../`; bare names stay refs or keywords:

```sh
/review ../web base
```
