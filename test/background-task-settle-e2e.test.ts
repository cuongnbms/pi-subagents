/**
 * background-task-settle-e2e.test.ts — a subagent that starts a background task
 * and ends its turn "waiting" is not done yet.
 *
 * pi-background-tasks' `bg_run` returns immediately and, when the task ends,
 * wakes the session with a follow-up turn. That turn starts after
 * `session.prompt()` has resolved, so a runner that returns on the prompt
 * reports the "waiting…" text as the agent's result and nobody collects the turn
 * that actually handles the task's outcome.
 *
 * Driven against the REAL pi runtime: a real session on a faux model, with a
 * fixture extension (`fixtures/fake-bg-tasks-ext.mjs`) speaking the
 * pi-background-tasks EventBus API v1 on the child's bus.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import type { AgentConfig } from "../src/types.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

// Real pi session construction; a cold first run under full-suite CPU
// contention can exceed vitest's 5s default.
vi.setConfig({ testTimeout: 30_000 });

const FIXTURE = resolve(fileURLToPath(new URL("./fixtures/fake-bg-tasks-ext.mjs", import.meta.url)));

interface FakeBgTasks {
  dropNotification: boolean;
  finish(id: string): void;
}
const fakeBg = () => (globalThis as { __fakeBgTasks?: FakeBgTasks }).__fakeBgTasks!;

describe("a subagent's run stays open for its own background tasks (real pi)", () => {
  let cwd: string;
  let faux: ReturnType<typeof registerFauxProvider>;
  let originalAgentDir: string | undefined;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "subagents-bg-settle-"));
    // Keep the machine's installed packages (a real pi-background-tasks among
    // them) out of the child: only the fixture may answer on its bus.
    originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-dir");
    faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
    registerAgents(
      new Map([
        [
          "e2e",
          {
            name: "e2e",
            description: "e2e",
            builtinToolNames: [],
            extensions: [FIXTURE],
            skills: false,
            systemPrompt: "You are e2e.",
            promptMode: "replace",
            inheritContext: false,
            runInBackground: false,
            isolated: false,
          } as AgentConfig,
        ],
      ]),
    );
  });
  afterEach(() => {
    faux.unregister();
    if (originalAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(cwd, { recursive: true, force: true });
  });

  function run(signal?: AbortSignal) {
    const model = faux.getModel();
    const backend = fauxModelBackend(model);
    const ctx: any = {
      cwd,
      model,
      getSystemPrompt: () => "PARENT",
      isProjectTrusted: () => true,
      modelRegistry: { ...backend.modelRegistry, runtime: backend.modelRuntime },
    };
    const pi: any = { exec: async () => ({ code: 1, stdout: "", stderr: "" }) };
    return runAgent(ctx, "e2e", "go", { pi, model, signal });
  }

  /** Turn 1 starts task t1; turn 2 ends "waiting" and then lets the task finish. */
  function startThenWait(taskArgs: Record<string, unknown> = {}, afterWaiting = () => fakeBg().finish("t1")) {
    return [
      fauxAssistantMessage(fauxToolCall("fake_bg_run", { id: "t1", ...taskArgs })),
      () => {
        setTimeout(afterWaiting, 50);
        return fauxAssistantMessage("WAITING");
      },
    ];
  }

  it("returns the follow-up turn that handled the task, not the waiting turn", async () => {
    faux.setResponses([...startThenWait(), fauxAssistantMessage("FINISHED")]);

    const result = await run();

    expect(result.responseText).toBe("FINISHED");
    expect(result.failure).toBeUndefined();
  });

  it("a resumed run waits the same way", async () => {
    faux.setResponses([fauxAssistantMessage("HELLO"), ...startThenWait(), fauxAssistantMessage("FINISHED")]);
    const { session } = await run();

    const resumed = await resumeAgent(session, "again", { type: "e2e" });

    expect(resumed.text).toBe("FINISHED");
    expect(resumed.failure).toBeUndefined();
  });

  it("does not wait for a task started without an automatic follow-up", async () => {
    faux.setResponses(startThenWait({ triggerOnCompletion: false }, () => {}));

    const result = await run();

    expect(result.responseText).toBe("WAITING");
  });

  it("stops waiting when the run is aborted", async () => {
    const controller = new AbortController();
    faux.setResponses(startThenWait({}, () => controller.abort()));

    const result = await run(controller.signal);

    expect(result.responseText).toBe("WAITING");
  });

  it("reports a task whose completion notification never arrives instead of waiting forever", async () => {
    faux.setResponses(
      startThenWait({}, () => {
        fakeBg().dropNotification = true;
        fakeBg().finish("t1");
      }),
    );

    const result = await run();

    expect(result.responseText).toBe("WAITING");
    expect(result.failure).toContain("t1");
  });
});
