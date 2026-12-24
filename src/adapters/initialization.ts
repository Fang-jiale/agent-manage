/** Bound setup so an unreachable local agent cannot hold maintenance indefinitely. */
export function initializationTimeoutMs(): number {
  const value = Number(process.env.YWM_AGENT_INIT_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.min(Math.floor(value), 60_000)) : 10_000;
}
