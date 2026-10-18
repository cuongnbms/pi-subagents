/**
 * background-tasks.ts — Keep a subagent's run open while it still owes a turn to
 * a background task it started.
 *
 * pi-background-tasks' `bg_run` returns at once; when the task ends it wakes the
 * session with a follow-up turn (`notifyOnCompletion` + `triggerOnCompletion`,
 * both on by default). That turn starts after `session.prompt()` has resolved,
 * so a runner that returns on the prompt reports the child's "waiting…" text as
 * its result, and the turn that handles the task's outcome reaches nobody.
 *
 * Read through the extension's public EventBus API v1 on the child's own bus —
 * pi-subagents does not depend on the package; with it absent, nothing waits.
 */

import { EventEmitter } from "node:events";
import type { AgentSession, EventBus } from "@earendil-works/pi-coding-agent";

const REQUEST_CHANNEL = "pi-background-tasks:request:v1";
const RESPONSE_CHANNEL = "pi-background-tasks:response:v1";
const TERMINAL_CHANNEL = "pi-background-tasks:terminal:v1";
const REQUEST_SCHEMA = "pi-background-tasks.extension-request.v1";

const REQUEST_TIMEOUT_MS = 5_000;
/** Safety net for a missed terminal event; the wait is otherwise event-driven. */
const POLL_MS = 5_000;
/** A terminal task's notification follows its terminal event almost at once. */
const LOST_NOTIFICATION_MS = 5_000;

/** The fields of pi-background-tasks' `BgTaskSnapshot` read here. */
interface TaskSnapshot {
  id: string;
  status: string;
  notified: boolean;
  notifyOnCompletion: boolean;
  triggerOnCompletion: boolean;
}

/** A child's bus, which also tells whether anything serves a channel. */
export interface ChildEventBus extends EventBus {
  listens(channel: string): boolean;
}

const trackers = new WeakMap<AgentSession, ChildEventBus>();
let nextRequestId = 0;

/**
 * The bus a child's extensions talk on, handed to its `DefaultResourceLoader` so
 * the runner holds it too. Same semantics as pi's own `createEventBus`; built
 * here so test suites that mock pi-coding-agent need no new export.
 */
export function createChildEventBus(): ChildEventBus {
  const emitter = new EventEmitter();
  return {
    listens: (channel) => emitter.listenerCount(channel) > 0,
    emit: (channel, data) => {
      emitter.emit(channel, data);
    },
    on: (channel, handler) => {
      const safeHandler = async (data: unknown) => {
        try {
          await handler(data);
        } catch (err) {
          console.error(`Event handler error (${channel}):`, err);
        }
      };
      emitter.on(channel, safeHandler);
      return () => emitter.off(channel, safeHandler);
    },
  };
}

/** Ask the service; undefined when it does not answer or answers with an error. */
function request(events: EventBus, operation: "status", timeoutMs: number): Promise<{ ok: boolean; result?: unknown } | undefined> {
  const requestId = `pi-subagents-${process.pid}-${++nextRequestId}`;
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => done(undefined), timeoutMs);
    const off = events.on(RESPONSE_CHANNEL, (data) => {
      const response = data as { request_id?: string; ok?: boolean; result?: unknown };
      if (response?.request_id === requestId) done({ ok: response.ok === true, result: response.result });
    });
    function done(value: { ok: boolean; result?: unknown } | undefined) {
      clearTimeout(timer);
      off();
      resolvePromise(value);
    }
    events.emit(REQUEST_CHANNEL, { schema_version: REQUEST_SCHEMA, request_id: requestId, operation, payload: {} });
  });
}

/** Bind a child session to the bus its extensions were loaded on. */
export function trackBackgroundTasks(session: AgentSession, events: ChildEventBus): void {
  trackers.set(session, events);
}

/** A task the child asked to be woken for, whose wake-up turn has not started yet. */
function owesTurn(task: TaskSnapshot): boolean {
  return task.notifyOnCompletion && task.triggerOnCompletion && !task.notified;
}

/**
 * Resolve once the child is idle and no background task still owes it a
 * follow-up turn. Returns a failure message when a task ended but its
 * notification never arrived. Stops early on abort.
 */
export async function waitForBackgroundTasks(
  session: AgentSession,
  options: { signal?: AbortSignal; isAborted?: () => boolean } = {},
): Promise<string | undefined> {
  const events = trackers.get(session);
  // No pi-background-tasks in this child: nothing can owe it a turn.
  if (!events?.listens(REQUEST_CHANNEL)) return undefined;
  const bus = events;

  return new Promise((resolvePromise) => {
    let finished = false;
    let checking = false;
    let recheck = false;
    /** When each terminal task was first seen still owing its notification. */
    const unnotifiedSince = new Map<string, number>();

    const offSession = session.subscribe((event) => {
      if (event.type === "agent_settled") schedule();
    });
    const offTerminal = bus.on(TERMINAL_CHANNEL, () => schedule());
    // Not unref'd: in print mode this wait may be all that keeps the process up.
    const poll = setInterval(() => schedule(), POLL_MS);
    const onAbort = () => finish(undefined);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    function finish(failure: string | undefined) {
      if (finished) return;
      finished = true;
      offSession();
      offTerminal();
      clearInterval(poll);
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise(failure);
    }

    // On a macrotask: a notification that lands while pi is emitting
    // `agent_settled` starts its turn only after that emission returns.
    function schedule() {
      if (!finished) setTimeout(check, 0);
    }

    async function check() {
      if (finished) return;
      if (checking) {
        recheck = true;
        return;
      }
      checking = true;
      try {
        do {
          recheck = false;
          if (options.signal?.aborted || options.isAborted?.()) return finish(undefined);
          // A turn in flight ends with `agent_settled`, which checks again.
          if (!session.isIdle) continue;
          const response = await request(bus, "status", REQUEST_TIMEOUT_MS);
          if (!response?.ok) return finish(undefined);
          if (!session.isIdle) continue;
          const tasks = ((response.result as { tasks?: TaskSnapshot[] }).tasks ?? []).filter(owesTurn);
          if (tasks.length === 0) return finish(undefined);
          if (tasks.some((t) => t.status === "running")) continue;
          // Only terminal tasks left, idle, and still no notification.
          const now = Date.now();
          for (const t of tasks) if (!unnotifiedSince.has(t.id)) unnotifiedSince.set(t.id, now);
          const lost = tasks.filter((t) => now - unnotifiedSince.get(t.id)! >= LOST_NOTIFICATION_MS);
          if (lost.length > 0) {
            return finish(`Background task ${lost.map((t) => t.id).join(", ")} ended but its completion notification never reached the agent.`);
          }
          setTimeout(schedule, LOST_NOTIFICATION_MS);
        } while (recheck && !finished);
      } finally {
        checking = false;
      }
    }

    schedule();
  });
}
