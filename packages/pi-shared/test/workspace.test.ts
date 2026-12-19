import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

// A consumer that resolves a published copy instead of this workspace tests the old code and ships it.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const lock: { packages: Record<string, { dependencies?: Record<string, string> }> } = JSON.parse(
    readFileSync(resolve(root, "package-lock.json"), "utf8"),
);
const SHARED = "@deathbeam/pi-shared";

describe("workspace wiring", () => {
    it("links the consumers to this workspace, never to a published copy", () => {
        const copies = Object.keys(lock.packages).filter(
            (path) => path.endsWith(`/node_modules/${SHARED}`) && path !== `node_modules/${SHARED}`,
        );
        assert.deepEqual(
            copies,
            [],
            `a package installs its own ${SHARED}; its range must be \`*\` or \`>=<version>\``,
        );
    });

    it("keeps every consumer updatable, never on a pinned range", () => {
        for (const [path, { dependencies }] of Object.entries(lock.packages)) {
            const range = dependencies?.[SHARED];
            if (range) assert.ok(range === "*" || /^>=\d+\.\d+\.\d+$/.test(range), `${path}: ${range}`);
        }
    });
});
