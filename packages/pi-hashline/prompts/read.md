Read a text file as `LINE#HASH:content` lines by default.

Use `offset` and `limit` to select a range. For example, `offset: 440, limit: 130` reads lines 440–569. To continue, use the next offset in the result.

The file content limit is {{DEFAULT_MAX_LINES}} lines or {{DEFAULT_MAX_BYTES}}, whichever comes first. Notices follow outside that limit.

Supported images return as attachments without anchors.
