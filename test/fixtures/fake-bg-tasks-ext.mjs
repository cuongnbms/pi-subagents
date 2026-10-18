/**
 * Stand-in for pi-background-tasks in the end-to-end test: the slice of its
 * EventBus API v1 (`capabilities`, `status`, terminal events) the runner reads,
 * and a `fake_bg_run` tool that behaves like `bg_run` — it returns at once, and
 * when the "task" ends it publishes the terminal snapshot, then wakes the
 * session with a follow-up turn, in that order (as `finalizeTask` does).
 *
 * The test drives it through `globalThis.__fakeBgTasks`:
 *   - `finish(id)` ends a task,
 *   - `dropNotification = true` ends tasks without notifying (a lost delivery).
 *
 * Plain ESM (.mjs) so node imports it without any TS transform step.
 */
import { Type } from "@sinclair/typebox";

const REQUEST = "pi-background-tasks:request:v1";
const RESPONSE = "pi-background-tasks:response:v1";
const TERMINAL = "pi-background-tasks:terminal:v1";

export default function (pi) {
  const tasks = new Map();
  const control = { tasks, dropNotification: false, finish };
  globalThis.__fakeBgTasks = control;

  function finish(id) {
    const task = tasks.get(id);
    // A timer from a test whose run already returned may land on the next test's instance.
    if (!task) return;
    task.status = "completed";
    task.exitCode = 0;
    pi.events.emit(TERMINAL, { schema_version: "pi-background-tasks.extension-terminal.v1", task: { ...task } });
    if (control.dropNotification || !task.notifyOnCompletion) return;
    task.notified = true;
    pi.sendMessage(
      {
        customType: "background-task-notification",
        content: `<background-task-notification><task-id>${id}</task-id><status>completed</status></background-task-notification>`,
        display: true,
        details: { ...task },
      },
      { deliverAs: "followUp", triggerTurn: task.triggerOnCompletion },
    );
  }

  pi.events.on(REQUEST, (data) => {
    const respond = (result) =>
      pi.events.emit(RESPONSE, {
        schema_version: "pi-background-tasks.extension-response.v1",
        request_id: data.request_id,
        operation: data.operation,
        ok: true,
        result,
      });
    // Answer asynchronously, as the real service does.
    queueMicrotask(() => {
      if (data.operation === "capabilities") respond({ api_version: 1, status: true });
      else if (data.operation === "status") respond({ tasks: [...tasks.values()].map((t) => ({ ...t })) });
    });
  });

  pi.registerTool({
    name: "fake_bg_run",
    label: "Fake bg_run",
    description: "Starts a fake background task. Used only by the end-to-end test.",
    parameters: Type.Object({
      id: Type.String(),
      triggerOnCompletion: Type.Optional(Type.Boolean()),
    }),
    async execute(_callId, params) {
      tasks.set(params.id, {
        id: params.id,
        status: "running",
        notified: false,
        notifyOnCompletion: true,
        triggerOnCompletion: params.triggerOnCompletion ?? true,
      });
      return { content: [{ type: "text", text: `Started background task ${params.id}` }] };
    },
  });
}
