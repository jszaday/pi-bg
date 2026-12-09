// Event bus bridge (DESIGN section 18): publishes task lifecycle events on pi.events and answers running-task queries.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TaskRegistry } from "../core/registry.js";
import { answerQuery, QUERY_CHANNEL, startedEvent, TASK_CHANNEL, transitionEvent, type BgTaskEvent } from "../core/task-events.js";

export interface TaskEventsDeps {
  registry: TaskRegistry;
  /** False when pi-bg is disabled or inactive (bash owned by another extension, Windows): queries are then left unanswered. */
  active: () => boolean;
}

/** Subscribes to the registry and the query channel; returns the unsubscribe. Never throws from a handler. */
export function installTaskEvents(pi: ExtensionAPI, deps: TaskEventsDeps): () => void {
  const publish = (e: BgTaskEvent | undefined) => {
    if (!e) return;
    try {
      pi.events.emit(TASK_CHANNEL, e);
    } catch {
      // a consumer failure must not break pi-bg
    }
  };
  const offs = [
    deps.registry.subscribeCreate((t) => publish(startedEvent(t))),
    deps.registry.subscribe((t, ev, applied) => publish(transitionEvent(t, ev, applied))),
    pi.events.on(QUERY_CHANNEL, (q) => {
      try {
        if (deps.active()) answerQuery(q, deps.registry.running());
      } catch {
        // leave the reply empty: the caller treats it as nothing running
      }
    }),
  ];
  return () => { for (const off of offs) off(); };
}
