/**
 * A token count the way pi's footer writes it — `999`, `1.2k`, `200k`, `1.5M`, `12M` — plus a `B` tier by the
 * same rule, for session totals the footer never reaches.
 */
export function formatTokens(count: number): string {
    if (count < 1000) return String(count);
    if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
    if (count < 1000000) return `${Math.round(count / 1000)}k`;
    if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
    if (count < 1000000000) return `${Math.round(count / 1000000)}M`;
    return `${(count / 1000000000).toFixed(1)}B`;
}
