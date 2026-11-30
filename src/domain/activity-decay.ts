export interface ActivityView {
  state: "active" | "faded" | "archived";
  lastActiveAt: string;
  archivedAt?: string;
}
const DAY = 24 * 60 * 60 * 1000;

/** Read-only activity projection; archival never removes data or stops a Run. */
export function activityView(
  item: {
    createdAt: string;
    updatedAt: string;
    lastActivityAt?: string;
    archived?: boolean;
    status?: string;
  },
  at = Date.now()
): ActivityView {
  const lastActiveAt = item.lastActivityAt || item.updatedAt || item.createdAt;
  const timestamp = Date.parse(lastActiveAt);
  // Invalid dates never make recoverable history disappear from the normal list.
  const elapsed = Number.isFinite(timestamp) ? Math.max(0, at - timestamp) : 0;
  if (["running", "starting", "cancelling"].includes(item.status || ""))
    return { state: "active", lastActiveAt };
  if (item.archived || elapsed > 7 * DAY)
    return {
      state: "archived",
      lastActiveAt,
      archivedAt: new Date(
        item.archived ? (Number.isFinite(timestamp) ? timestamp : at) : timestamp + 7 * DAY
      ).toISOString()
    };
  return { state: elapsed > 3 * DAY ? "faded" : "active", lastActiveAt };
}

export function compareActivity(a: { activity: ActivityView }, b: { activity: ActivityView }): number {
  const rank = { active: 0, faded: 1, archived: 2 };
  return (
    rank[a.activity.state] - rank[b.activity.state] ||
    b.activity.lastActiveAt.localeCompare(a.activity.lastActiveAt)
  );
}
