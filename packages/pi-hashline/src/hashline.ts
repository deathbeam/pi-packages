/**
 * Hashline engine: hash-anchored line editing.
 *
 * Vendored & adapted from oh-my-pi (MIT, github.com/can1357/oh-my-pi).
 */

export type { HashlineToolEdit } from "./hashline/parse";
export { HASH_LENGTH, computeLineHash } from "./hashline/hash";
export { isTextReplaceKey, resolveEditAnchors } from "./hashline/parse";
export { applyHashlineEdits, type NoopEdit } from "./hashline/apply";
export {
    computeAffectedLineRange,
    computeChangedLineRange,
    formatHashlineRegion,
    splitTrailingNotices,
    splitVisibleLines,
    stripHashlinePrefixes,
} from "./hashline/format";
export { sanitizeOutput } from "@deathbeam/pi-shared";
