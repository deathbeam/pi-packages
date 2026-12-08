/** A dollar amount for a table cell: exact at zero, precise for the sub-cent costs single calls add up from. */
export function formatCost(cost: number): string {
    if (cost === 0) return "$0.00";
    if (cost < 0.01) return `$${cost.toFixed(4)}`;
    if (cost < 100) return `$${cost.toFixed(2)}`;
    return `$${Math.round(cost).toLocaleString("en-US")}`;
}
