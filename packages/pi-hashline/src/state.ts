interface NoopEntry {
    payloadKey: string;
    count: number;
}

const MAX_PATHS = 32;
const MAX_VERSIONS_PER_PATH = 16;
// Soft cap: JS string length counts UTF-16 code units, not bytes.
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

// Paths and their versions are both newest-first.
const pathOrder: string[] = [];
const pathMap = new Map<string, string[]>();
// Paths first seen through grep; evicted before read snapshots.
const grepPaths = new Set<string>();

const NOOP_HARD_LIMIT = 3;

const noopTracker = new Map<string, NoopEntry>();

// Prevent a model from repeating an already-applied append after assuming it failed.
const appliedPayloadTracker = new Map<string, string>();

function totalSize(): number {
    let n = 0;
    for (const versions of pathMap.values()) {
        for (const version of versions) {
            n += version.length;
        }
    }
    return n;
}

/** Grep-only paths go first, so a broad search cannot squeeze out read snapshots. */
function evictionTarget(): string | undefined {
    return pathOrder.findLast((path) => grepPaths.has(path)) ?? pathOrder.at(-1);
}

function evictOldestVersion(): void {
    const target = evictionTarget();
    if (target === undefined) return;
    const versions = pathMap.get(target);
    if (!versions?.length) return;
    versions.pop();
    if (versions.length === 0) {
        pathMap.delete(target);
        grepPaths.delete(target);
        pathOrder.splice(pathOrder.indexOf(target), 1);
    }
}

function moveToFront(canonicalPath: string): void {
    const idx = pathOrder.indexOf(canonicalPath);
    if (idx > 0) {
        pathOrder.splice(idx, 1);
        pathOrder.unshift(canonicalPath);
    }
}

export function rememberReadSnapshot(canonicalPath: string, content: string, fromGrep = false): void {
    // Only a path first seen through grep is evictable.
    if (!fromGrep) {
        grepPaths.delete(canonicalPath);
    } else if (!pathMap.has(canonicalPath)) {
        grepPaths.add(canonicalPath);
    }

    const existing = pathMap.get(canonicalPath);

    if (existing && existing.length > 0 && existing[0] === content) {
        moveToFront(canonicalPath);
        return;
    }

    if (existing) {
        existing.unshift(content);
        while (existing.length > MAX_VERSIONS_PER_PATH) {
            existing.pop();
        }
        moveToFront(canonicalPath);
    } else {
        if (pathOrder.length >= MAX_PATHS) {
            const lruPath = evictionTarget()!;
            pathMap.delete(lruPath);
            grepPaths.delete(lruPath);
            pathOrder.splice(pathOrder.indexOf(lruPath), 1);
        }
        pathMap.set(canonicalPath, [content]);
        pathOrder.unshift(canonicalPath);
    }

    while (totalSize() > MAX_TOTAL_BYTES) {
        evictOldestVersion();
        if (pathMap.size === 0) break;
    }
}

// Duplicate-edit detection compares against the newest snapshot only.
export function getReadSnapshot(canonicalPath: string): string | null {
    const versions = pathMap.get(canonicalPath);
    return versions && versions.length > 0 ? versions[0]! : null;
}

export function getReadSnapshotVersions(canonicalPath: string): string[] {
    const versions = pathMap.get(canonicalPath);
    return versions ? [...versions] : [];
}

// Repeated identical no-ops need a hard error; soft hints do not stop model loops.

export function recordNoopEdit(path: string, payloadKey: string): { count: number; escalate: boolean } {
    const existing = noopTracker.get(path);
    const count = existing?.payloadKey === payloadKey ? existing.count + 1 : 1;
    noopTracker.set(path, { payloadKey, count });
    return { count, escalate: count >= NOOP_HARD_LIMIT };
}

export function recordAppliedEdit(path: string, payloadKey: string): void {
    noopTracker.delete(path);
    appliedPayloadTracker.set(path, payloadKey);
}

// The caller must also verify that the file still has its post-edit content.
export function isDuplicateAppliedPayload(path: string, payloadKey: string): boolean {
    return appliedPayloadTracker.get(path) === payloadKey;
}

// A deliberate re-read permits the same payload again.
export function clearAppliedPayload(path: string): void {
    appliedPayloadTracker.delete(path);
}
