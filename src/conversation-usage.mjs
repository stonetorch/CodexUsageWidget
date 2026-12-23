// The session estimate covers completed history. Add the active turn only where both estimates exist.
export function conversationQuota(quota, activeTurn, quotaWindows) {
  return Object.fromEntries(["primary", "secondary"].map((window) => {
    const history = quota?.[window];
    if (!activeTurn || quotaWindows?.[window] === "unlimited" || !Number.isFinite(history?.percent)) return [window, history];
    const active = activeTurn.quotaEstimate?.[window];
    if (!Number.isFinite(active?.percent)) return [window, { ...history, excludesActive: true }];
    const source = active.source === "observed-lower-bound" ? "estimated-lower-bound" : history.source;
    return [window, { ...history, percent: history.percent + active.percent, source }];
  }));
}
