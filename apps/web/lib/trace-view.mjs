// Metadata only. Never equate an AssistX correlation ID with a launcher job ID.
export function filterTraceRows(rows, { query = "", source = "all", outcome = "all" } = {}) {
  const term = String(query).trim().slice(0, 128).toLowerCase();
  return rows.filter(row => {
    if (source === "assistx" && row.source !== "assistx") return false;
    if (source === "launcher" && row.source !== "launcher") return false;
    if (outcome !== "all" && row.status !== outcome) return false;
    return !term || [row.id, row.kind, row.model].some(value =>
      typeof value === "string" && value.toLowerCase().includes(term));
  });
}
export function resolveTraceSelection(rows, key) {
  // Never persist stale detail beyond the currently authorized snapshot.
  return rows.find(row => row.key === key) || null;
}
export function traceDuration(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value + " ms" : "Unknown";
}
