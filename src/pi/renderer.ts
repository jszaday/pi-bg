// Renderer for pi-bg:task notification messages (S5). Collapsed: one line per task; expanded: the full notification text.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { NotificationItem } from "../contract.js";
import { monitorText, notificationText, REDELIVERY_LABEL } from "../core/format.js";
import { isErrorOutcome } from "../core/notify-policy.js";
import { MONITOR_TYPE, NOTIFICATION_TYPE, type MonitorDetails, type NotificationDetails } from "./runtime.js";

function isDetails(d: unknown): d is NotificationDetails {
  const b = (d as NotificationDetails | undefined)?.batch;
  return Array.isArray(b?.items) && b.items.length > 0;
}

/** First line of the task's block in the notification text, e.g. "bg1 (build) exited with code 0 after 12s." */
function oneLine(item: NotificationItem): string {
  return notificationText({ items: [item], redelivery: false }).split("\n")[1] ?? item.task.id;
}

export function registerNotificationRenderer(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<NotificationDetails>(NOTIFICATION_TYPE, (message, options, theme) => {
    if (!isDetails(message.details)) {
      const content = typeof message.content === "string" ? message.content : message.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      return new Text(content, 1, 0);
    }
    const batch = message.details.batch;
    // A leftover report is shown as sent, not rebuilt: its wording depends on the policy and the window at that time (#74).
    if (options.expanded) {
      const sent = typeof message.content === "string" ? message.content : message.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      return new Text(batch.items.some((i) => i.task.leftovers?.length) ? sent : notificationText(batch), 1, 0);
    }
    const lines = batch.items.map((item) => theme.fg(isErrorOutcome(item.task) ? "error" : "success", oneLine(item)));
    if (batch.redelivery) lines.unshift(theme.fg("muted", REDELIVERY_LABEL));
    return new Text(lines.join("\n"), 1, 0);
  });
}

/** Collapsed: the first line of the message and the last new line; expanded: the full text. */
export function registerMonitorRenderer(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<MonitorDetails>(MONITOR_TYPE, (message, options, theme) => {
    const batch = message.details?.batch;
    if (!batch || !Array.isArray(batch.lines) || batch.lines.length === 0) {
      const content = typeof message.content === "string" ? message.content : message.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      return new Text(content, 1, 0);
    }
    const full = monitorText(batch);
    if (options.expanded) return new Text(full, 1, 0);
    const head = full.split("\n")[0].replace(/:$/, "");
    return new Text(theme.fg("muted", `${head}, last: ${batch.lines[batch.lines.length - 1]}`), 1, 0);
  });
}
