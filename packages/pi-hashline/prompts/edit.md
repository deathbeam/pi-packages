Patch a text file. Copy `LINE#HASH` as one unit from the target line. All edits apply together to the original lines, so never adjust line numbers between edits.

Ops:

- `replace`: replace the line at `pos`, or the inclusive range `pos`..`end`, with `lines`. Without `end`, only the line at `pos` is replaced, regardless of how many entries `lines` has. `lines: []` deletes the range.
- `append`: insert `lines` after `pos`, or at EOF when `pos` is omitted.
- `prepend`: insert `lines` before `pos`, or at BOF when `pos` is omitted.

Example with a single-line replacement and a range deletion:

```json
{
    "path": "src/main.ts",
    "edits": [
        { "op": "replace", "pos": "12#MQQ", "lines": ["const x = 1;"] },
        { "op": "replace", "pos": "5#VRQ", "end": "8#QVQ", "lines": [] }
    ]
}
```

Rules:

- Put only the new file content in `lines`, with exact indentation. Leave out anchor prefixes, diff markers, and unchanged lines outside the replacement.
- For extra validation, especially at range endpoints, copy the anchor with its original `:content` suffix (`"12#MQQ:const x = 1;"`). To shorten a long line, keep the start and mark the cut with `...` (`"12#MQQ:const x = ..."`).
- Merge overlapping edits. Adjacent replacements are allowed. Combine insertions at the same position into one operation.
