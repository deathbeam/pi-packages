import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "vitest";
import { resolveToCwd, sessionRoot } from "../src/path.ts";

const cwd = "/work/project";

describe("resolveToCwd", () => {
    it("resolves a relative path against the cwd and leaves an absolute one alone", () => {
        assert.equal(resolveToCwd("src/a.ts", cwd), "/work/project/src/a.ts");
        assert.equal(resolveToCwd("/abs/a.ts", cwd), "/abs/a.ts");
    });

    it("normalises unicode spaces and strips one leading @", () => {
        assert.equal(resolveToCwd("a\u00a0b.ts", cwd), "/work/project/a b.ts");
        assert.equal(resolveToCwd("a\u3000b.ts", cwd), "/work/project/a b.ts");
        assert.equal(resolveToCwd("@src/a.ts", cwd), "/work/project/src/a.ts");
    });

    it("expands ~ against the home directory", () => {
        assert.equal(resolveToCwd("~", cwd), homedir());
        assert.equal(resolveToCwd("~/x.txt", cwd), join(homedir(), "x.txt"));
        assert.equal(resolveToCwd("@~/x.txt", cwd), join(homedir(), "x.txt"));
    });

    it("converts a file:// URL, and treats an invalid one as a plain path", () => {
        assert.equal(resolveToCwd(pathToFileURL("/work/my file.txt").href, cwd), "/work/my file.txt");
        assert.equal(resolveToCwd("file:///%zz", cwd), resolve(cwd, "file:///%zz"));
    });
});

describe("sessionRoot", () => {
    const sm = (dir: string, usesDefault: boolean) => ({
        getSessionDir: () => dir,
        usesDefaultSessionDir: () => usesDefault,
    });

    it("scans the parent of the encoded-cwd dir under the default layout", () => {
        assert.equal(sessionRoot(sm("/sessions/--proj--", true)), "/sessions");
    });

    it("scans a custom session dir itself", () => {
        assert.equal(sessionRoot(sm("/custom/sessions", false)), "/custom/sessions");
    });

    it("reports an absent dir (--no-session) as empty under either layout", () => {
        assert.equal(sessionRoot(sm("", true)), "");
        assert.equal(sessionRoot(sm("", false)), "");
    });
});
