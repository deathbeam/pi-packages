Search files with ripgrep. By default, each matching line includes a `LINE#HASH` anchor you can use directly in `edit`. Searches respect `.gitignore` and include hidden files except `.git` metadata.

For broad results, check the match count, narrow the search with `path` or `glob`, then refine `pattern`. Add `context` once the match set is small.

Results stop at {{DEFAULT_MAX_LINES}} lines or {{DEFAULT_MAX_BYTES}}, whichever comes first. The summary and notices follow outside that limit.
