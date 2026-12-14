import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeQueueEntry,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin, { MAX_HOLDS_PER_DISPATCH } from "../server";

const ROOT = { model: "provider/root-model", reasoningLevel: "high" };
const CHILD = { model: "provider/child-model", reasoningLevel: "medium" };
/** A configured rule; `fresh: true` leaves the plugin on its empty defaults. */
const CONFIGURED = {
  providerId: "pi",
  rootModel: ROOT.model,
  rootReasoningLevel: ROOT.reasoningLevel,
  childModel: CHILD.model,
  childReasoningLevel: CHILD.reasoningLevel,
};
const FUTURE = Date.now() + 60_000;

type Thread = ReturnType<typeof makeThreadResponse>;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

async function fixture(options: {
  threads?: Thread[];
  execution?: Record<string, { model: string; reasoningLevel: string }>;
  settings?: Record<string, string | number | boolean>;
  rows?: ReturnType<typeof makeQueueEntry>[];
  updateFails?: boolean;
  fresh?: boolean;
} = {}) {
  const threads = new Map((options.threads ?? []).map((t) => [t.id, t]));
  const execution = new Map(Object.entries(options.execution ?? {}));
  const rows = options.rows ?? [];
  const update = vi.fn(async (args: { threadId: string; model?: string; reasoningLevel?: string }) => {
    if (options.updateFails) throw new Error("model not offered");
    execution.set(args.threadId, { model: args.model!, reasoningLevel: args.reasoningLevel! });
    return threads.get(args.threadId)!;
  });
  const rowUpdate = vi.fn(async (args: { queuedMessageId: string; model?: string; reasoningLevel?: string }) => {
    const row = rows.find((r) => r.id === args.queuedMessageId)!;
    Object.assign(row, { model: args.model, reasoningLevel: args.reasoningLevel });
    return row;
  });
  const metadata = vi.fn(async (_args: unknown) => ({}));
  const notify = vi.fn(async () => ({ ok: true, channels: [] }));
  const host = createFakePluginHost({
    pluginId: "model-rule",
    settings: { ...(options.fresh ? {} : CONFIGURED), ...options.settings },
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const thread = threads.get(threadId);
          if (!thread) throw new Error("Thread not found");
          return thread;
        },
        list: async () => [...threads.values()],
        defaultExecutionOptions: async ({ threadId }: { threadId: string }) => {
          const value = execution.get(threadId);
          return value
            ? { ...value, permissionMode: "full", serviceTier: "default", source: "client/thread/start" }
            : null;
        },
        update,
        getPluginMetadata: async () => ({}),
        updatePluginMetadata: metadata,
        queuedMessages: { list: async () => rows, update: rowUpdate },
      },
      plugins: { callRpc: notify },
    } as never,
  });
  await plugin(host.bb);
  cleanup.push(() => host.harness.lifecycle.dispose());
  const hook = host.harness.registrations.hooks["message.dispatch"]!;
  const dispatch = (thread: Thread, requested: { model: string; reasoningLevel: string }, extra = {}) =>
    hook(
      makeMessageDispatchHookContext({
        thread,
        attempt: "start-turn",
        requestedExecution: {
          providerId: thread.providerId,
          ...requested,
          serviceTier: "default",
          permissionMode: "full",
        },
        ...extra,
      }),
    );
  return { ...host, threads, execution, update, rowUpdate, metadata, notify, dispatch };
}

const root = (overrides: Partial<Thread> = {}) =>
  makeThreadResponse({ id: "thr_root", providerId: "pi", parentThreadId: null, createdAt: FUTURE, ...overrides });
const child = (overrides: Partial<Thread> = {}) =>
  makeThreadResponse({ id: "thr_child", providerId: "pi", parentThreadId: "thr_root", createdAt: FUTURE, ...overrides });

describe("role routes", () => {
  const roleRoutes = [
    "pi orchestration,implementation provider/code high",
    "pi debug,complex-debugging provider/debug high",
    "pi review,reviewer provider/check high",
    "pi research provider/check medium",
    "other debug debug-model high",
  ].join("\n");

  it.each([
    ["Orchestration: plan", "provider/code", "high"],
    ["Implementation: build", "provider/code", "high"],
    ["  DEBUG : investigate", "provider/debug", "high"],
    ["Complex debugging: regression", "provider/debug", "high"],
    ["Review: patch", "provider/check", "high"],
    ["Reviewer: patch", "provider/check", "high"],
    ["Research: docs", "provider/check", "medium"],
  ])("uses the same route on creation and first dispatch for %s", async (title, model, reasoningLevel) => {
    const thread = child({ parentThreadId: "thr_child_parent", title });
    const f = await fixture({ settings: { roleRoutes }, threads: [thread] });
    const wanted = { model, reasoningLevel };
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    expect(f.update).toHaveBeenCalledWith({ threadId: thread.id, ...wanted });
    expect(await f.dispatch(thread, CHILD)).toMatchObject({ action: "wait" });
    expect(await f.dispatch(thread, wanted)).toEqual({ action: "proceed" });
  });

  it("keeps root, untagged and unrelated titles on the original rules", async () => {
    const f = await fixture({ settings: { roleRoutes } });
    expect(await f.dispatch(root({ title: "Debug: issue" }), ROOT)).toEqual({ action: "proceed" });
    for (const title of [null, "Debug issue", "Task: debug: issue", "Debugging: issue"]) {
      expect(await f.dispatch(child({ title }), CHILD)).toEqual({ action: "proceed" });
    }
  });

  it("uses the explicit provider's route for both thread and held message", async () => {
    const thread = child({ providerId: "other", title: "Debug: issue" });
    const row = makeQueueEntry({
      id: "held",
      threadId: thread.id,
      ...CHILD,
      waitingOn: { kind: "plugin", pluginId: "model-rule", reason: "x" },
    });
    const f = await fixture({ settings: { roleRoutes }, threads: [thread], rows: [row] });
    const wanted = { model: "debug-model", reasoningLevel: "high" };
    expect(await f.dispatch(thread, CHILD)).toMatchObject({ action: "wait" });
    await f.harness.behavior.emitThreadEvent("message.queued", { entry: row });
    expect(f.update).toHaveBeenCalledWith({ threadId: thread.id, ...wanted });
    expect(f.rowUpdate).toHaveBeenCalledWith(expect.objectContaining({ queuedMessageId: row.id, ...wanted }));
    expect(await f.dispatch(thread, wanted)).toEqual({ action: "proceed" });
    expect(f.notify).not.toHaveBeenCalled();
  });

  it("does not route a provider without a matching role or bypass strict mode", async () => {
    const thread = child({ providerId: "other", title: "Research: docs" });
    const f = await fixture({ threads: [thread], settings: { roleRoutes } });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    expect(f.update).not.toHaveBeenCalled();
    expect(f.notify).toHaveBeenCalledOnce();
    const strict = await fixture({ settings: { roleRoutes, rejectOtherProviders: true } });
    expect(await strict.dispatch({ ...thread, title: "Debug: issue" }, CHILD)).toMatchObject({ action: "reject" });
  });

  it("re-evaluates the role when a held thread changes title", async () => {
    const thread = child({ title: "Research: docs" });
    const row = makeQueueEntry({
      id: "held",
      threadId: thread.id,
      ...CHILD,
      waitingOn: { kind: "plugin", pluginId: "model-rule", reason: "x" },
    });
    const f = await fixture({ settings: { roleRoutes }, threads: [thread], rows: [row] });
    expect(await f.dispatch(thread, CHILD)).toMatchObject({ action: "wait" });
    f.threads.set(thread.id, { ...thread, title: "Review: patch" });
    await f.harness.behavior.emitThreadEvent("message.queued", { entry: row });
    expect(row).toMatchObject({ model: "provider/check", reasoningLevel: "high" });
  });

  it("applies a new route without reload and removes it on reparenting to root", async () => {
    const thread = child({ title: "Debug: issue" });
    const f = await fixture({ threads: [thread] });
    expect(await f.dispatch(thread, CHILD)).toEqual({ action: "proceed" });
    await f.harness.behavior.setSettings({ roleRoutes });
    expect(await f.dispatch(thread, CHILD)).toMatchObject({ action: "wait" });
    const detached = { ...thread, parentThreadId: null };
    f.threads.set(thread.id, detached);
    await f.harness.behavior.emitThreadEvent("experimental_thread.parentChanged", {
      thread: detached,
      previousParentThreadId: thread.parentThreadId,
    });
    expect(f.update).toHaveBeenCalledWith({ threadId: thread.id, ...ROOT });
  });

  it("still skips hidden threads and unconfigured child defaults", async () => {
    const thread = child({ title: "Debug: issue" });
    const f = await fixture({ settings: { roleRoutes } });
    expect(await f.dispatch({ ...thread, visibility: "hidden" }, CHILD)).toEqual({ action: "proceed" });
    const noChild = await fixture({ settings: { roleRoutes, childModel: "" } });
    expect(await noChild.dispatch(thread, ROOT)).toEqual({ action: "proceed" });
  });

  it.each(["pi debug x", "pi debug: x high", "pi debug x high\npi DEBUG y high"])(
    "rejects malformed or duplicate routes: %s", async (value) => {
      const f = await fixture();
      await expect(f.harness.behavior.setSettings({ roleRoutes: value })).rejects.toThrow();
    },
  );
});

describe("thread events", () => {
  it("moves a new root thread from the child pair to the root pair", async () => {
    const thread = root();
    const f = await fixture({ threads: [thread], execution: { thr_root: CHILD } });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    expect(f.update).toHaveBeenCalledWith({ threadId: "thr_root", ...ROOT });
  });

  it("moves a new child thread from the root pair to the child pair", async () => {
    const thread = child();
    const f = await fixture({ threads: [thread], execution: { thr_child: ROOT } });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    expect(f.update).toHaveBeenCalledWith({ threadId: "thr_child", ...CHILD });
  });

  it("does not update a thread that already matches", async () => {
    const thread = child();
    const f = await fixture({ threads: [thread], execution: { thr_child: CHILD } });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    expect(f.update).not.toHaveBeenCalled();
  });

  it("re-reads the thread, so a stale parent-changed event cannot win", async () => {
    const now = root({ id: "thr_x" });
    const f = await fixture({ threads: [now], execution: { thr_x: ROOT } });
    // The event still says "has a parent"; the thread lost it since.
    await f.harness.behavior.emitThreadEvent("experimental_thread.parentChanged", {
      thread: { ...now, parentThreadId: "thr_old" },
      previousParentThreadId: null,
    });
    expect(f.update).not.toHaveBeenCalled();
  });

  it("follows a thread that gains a parent", async () => {
    const thread = child({ id: "thr_x" });
    const f = await fixture({ threads: [thread], execution: { thr_x: ROOT } });
    await f.harness.behavior.emitThreadEvent("experimental_thread.parentChanged", {
      thread,
      previousParentThreadId: null,
    });
    expect(f.update).toHaveBeenCalledWith({ threadId: "thr_x", ...CHILD });
  });

  it.each([
    ["archived", { archivedAt: 1 }],
    ["hidden", { visibility: "hidden" as const }],
    ["older than the install", { createdAt: 1 }],
  ])("leaves a thread that is %s alone", async (_name, overrides) => {
    const thread = root(overrides);
    const f = await fixture({ threads: [thread], execution: { thr_root: CHILD } });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    expect(f.update).not.toHaveBeenCalled();
  });

  it("does nothing when the rule is off", async () => {
    const thread = root();
    const f = await fixture({ threads: [thread], execution: { thr_root: CHILD }, settings: { enabled: false } });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    expect(f.update).not.toHaveBeenCalled();
  });

  it("flags a thread on another provider once, and never updates it", async () => {
    const thread = root({ providerId: "codex" });
    const f = await fixture({ threads: [thread] });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    await f.harness.behavior.emitThreadEvent("thread.unarchived", { thread });
    expect(f.update).not.toHaveBeenCalled();
    expect(f.metadata).toHaveBeenCalledTimes(1);
    expect(f.metadata.mock.calls[0]?.[0]).toMatchObject({
      threadId: "thr_root",
      pluginId: "model-rule",
      set: { violation: "provider", providerId: "codex", wantedModel: ROOT.model },
    });
    expect(f.notify).toHaveBeenCalledTimes(1);
  });

  it("uses the models from settings", async () => {
    const thread = root();
    const f = await fixture({
      threads: [thread],
      execution: { thr_root: CHILD },
      settings: { rootModel: "x/y", rootReasoningLevel: "low" },
    });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    expect(f.update).toHaveBeenCalledWith({ threadId: "thr_root", model: "x/y", reasoningLevel: "low" });
  });
});

describe("message.dispatch hook", () => {
  it("lets a turn on the right model through", async () => {
    const f = await fixture();
    expect(await f.dispatch(root(), ROOT)).toEqual({ action: "proceed" });
    expect(await f.dispatch(child(), CHILD)).toEqual({ action: "proceed" });
  });

  it("holds a first turn that would start on the wrong model", async () => {
    const f = await fixture();
    const decision = await f.dispatch(root(), CHILD);
    expect(decision).toMatchObject({ action: "wait" });
    expect((decision as { reason: string }).reason).toContain(ROOT.model);
  });

  it("retargets the held row and the thread, then asks core to re-check", async () => {
    const thread = child();
    const row = makeQueueEntry({
      id: "q1",
      threadId: thread.id,
      ...ROOT,
      waitingOn: { kind: "plugin", pluginId: "model-rule", reason: "x" },
    });
    const f = await fixture({ threads: [thread], execution: { thr_child: ROOT }, rows: [row] });
    await f.dispatch(thread, ROOT);
    await f.harness.behavior.emitThreadEvent("message.queued", { entry: row });
    expect(f.rowUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "thr_child", queuedMessageId: "q1", ...CHILD }),
    );
    expect(f.update).toHaveBeenCalledWith({ threadId: "thr_child", ...CHILD });
    expect(f.harness.inspection.recheckCount).toBeGreaterThan(0);
    // The re-attempt now carries the right pair.
    expect(await f.dispatch(thread, CHILD)).toEqual({ action: "proceed" });
  });

  it("ignores rows another plugin holds", async () => {
    const thread = child();
    const row = makeQueueEntry({
      id: "q1",
      threadId: thread.id,
      ...ROOT,
      waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: "x" },
    });
    const f = await fixture({ threads: [thread], rows: [row] });
    await f.harness.behavior.emitThreadEvent("message.queued", { entry: row });
    expect(f.rowUpdate).not.toHaveBeenCalled();
    expect(f.update).not.toHaveBeenCalled();
  });

  it("gives up instead of holding a message forever", async () => {
    const f = await fixture({ updateFails: true });
    const thread = root();
    for (let i = 0; i < MAX_HOLDS_PER_DISPATCH; i += 1) {
      expect(await f.dispatch(thread, CHILD)).toMatchObject({ action: "wait" });
    }
    expect(await f.dispatch(thread, CHILD)).toEqual({ action: "proceed" });
    expect(f.harness.inspection.logEntries.some((e) => e.level === "error")).toBe(true);
  });

  it("does not hold a message that joins a running turn", async () => {
    const f = await fixture();
    expect(await f.dispatch(root(), CHILD, { attempt: "join-turn" })).toEqual({ action: "proceed" });
  });

  it.each([
    ["archived", { archivedAt: 1 }],
    ["hidden", { visibility: "hidden" as const }],
    ["older than the install", { createdAt: 1 }],
  ])("does not hold a thread that is %s", async (_name, overrides) => {
    const f = await fixture();
    expect(await f.dispatch(root(overrides), CHILD)).toEqual({ action: "proceed" });
  });

  it("holds older threads once existing threads are included", async () => {
    const f = await fixture({ settings: { includeExistingThreads: true } });
    expect(await f.dispatch(root({ createdAt: 1 }), CHILD)).toMatchObject({ action: "wait" });
  });

  it("does not hold when the rule is off", async () => {
    const f = await fixture({ settings: { enabled: false } });
    expect(await f.dispatch(root(), CHILD)).toEqual({ action: "proceed" });
  });

  it("flags, but lets through, a thread on another provider", async () => {
    const thread = root({ providerId: "codex" });
    const f = await fixture({ threads: [thread] });
    expect(await f.dispatch(thread, { model: "gpt", reasoningLevel: "high" })).toEqual({ action: "proceed" });
    await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(1));
  });

  it("refuses another provider when told to", async () => {
    const thread = root({ providerId: "codex" });
    const f = await fixture({ threads: [thread], settings: { rejectOtherProviders: true } });
    const decision = await f.dispatch(thread, { model: "gpt", reasoningLevel: "high" });
    expect(decision).toMatchObject({ action: "reject" });
    expect(f.notify).not.toHaveBeenCalled();
  });
});

describe("unconfigured (fresh install)", () => {
  it("lets every first turn through, root and child", async () => {
    const f = await fixture({ fresh: true });
    expect(await f.dispatch(root(), CHILD)).toEqual({ action: "proceed" });
    expect(await f.dispatch(child(), ROOT)).toEqual({ action: "proceed" });
    expect(await f.dispatch(root({ providerId: "codex" }), ROOT)).toEqual({ action: "proceed" });
  });

  it("does not update, flag or notify on thread events", async () => {
    const pi = root();
    const other = child({ providerId: "codex" });
    const f = await fixture({
      fresh: true,
      threads: [pi, other],
      execution: { thr_root: CHILD },
    });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread: pi });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread: other });
    await f.harness.behavior.emitThreadEvent("thread.unarchived", { thread: pi });
    expect(f.update).not.toHaveBeenCalled();
    expect(f.metadata).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
  });

  it("does not refuse other providers, even when told to", async () => {
    const f = await fixture({ fresh: true, settings: { rejectOtherProviders: true } });
    expect(await f.dispatch(root({ providerId: "codex" }), ROOT)).toEqual({ action: "proceed" });
  });

  it("stays a no-op when models are set but the provider is not", async () => {
    const thread = root();
    const f = await fixture({
      threads: [thread],
      execution: { thr_root: CHILD },
      settings: { providerId: "" },
    });
    expect(await f.dispatch(thread, CHILD)).toEqual({ action: "proceed" });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    expect(f.update).not.toHaveBeenCalled();
  });

  it("enforces root threads only when only the root pair is set", async () => {
    const f = await fixture({ settings: { childModel: "", childReasoningLevel: "" } });
    expect(await f.dispatch(root(), CHILD)).toMatchObject({ action: "wait" });
    expect(await f.dispatch(child(), ROOT)).toEqual({ action: "proceed" });
  });

  it("enforces child threads only when only the child pair is set", async () => {
    const f = await fixture({ settings: { rootModel: "" } });
    expect(await f.dispatch(child(), ROOT)).toMatchObject({ action: "wait" });
    expect(await f.dispatch(root(), CHILD)).toEqual({ action: "proceed" });
  });

  it("does not sweep, even with existing threads included", async () => {
    const thread = root({ createdAt: 1, status: "idle" });
    const f = await fixture({
      fresh: true,
      threads: [thread],
      execution: { thr_root: CHILD },
      settings: { includeExistingThreads: true },
    });
    const service = f.harness.behavior.runService("startup-sweep");
    await new Promise((resolve) => setTimeout(resolve, 20));
    service.controller.abort();
    await service.done;
    expect(f.update).not.toHaveBeenCalled();
  });

  it("releases a held row without retargeting it once the rule is emptied", async () => {
    const thread = child();
    const row = makeQueueEntry({
      id: "q1",
      threadId: thread.id,
      ...ROOT,
      waitingOn: { kind: "plugin", pluginId: "model-rule", reason: "x" },
    });
    const f = await fixture({ fresh: true, threads: [thread], rows: [row] });
    await f.harness.behavior.emitThreadEvent("message.queued", { entry: row });
    expect(f.rowUpdate).not.toHaveBeenCalled();
    expect(f.update).not.toHaveBeenCalled();
    expect(f.harness.inspection.recheckCount).toBeGreaterThan(0);
  });
});

describe("configurable provider", () => {
  it("enforces the rule on the provider from settings", async () => {
    const thread = root({ providerId: "claude-code" });
    const f = await fixture({
      threads: [thread],
      execution: { thr_root: CHILD },
      settings: { providerId: "claude-code" },
    });
    expect(await f.dispatch(thread, CHILD)).toMatchObject({ action: "wait" });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    expect(f.update).toHaveBeenCalledWith({ threadId: "thr_root", ...ROOT });
  });

  it("treats a thread on a different provider as the wrong one", async () => {
    const thread = root({ providerId: "pi" });
    const f = await fixture({ threads: [thread], settings: { providerId: "claude-code" } });
    await f.harness.behavior.emitThreadEvent("thread.created", { thread });
    expect(f.update).not.toHaveBeenCalled();
    expect(f.metadata.mock.calls[0]?.[0]).toMatchObject({
      set: { violation: "provider", providerId: "pi", wantedProviderId: "claude-code" },
    });
  });

  it("names the provider from settings when it refuses a message", async () => {
    const thread = root({ providerId: "pi" });
    const f = await fixture({
      threads: [thread],
      settings: { providerId: "claude-code", rejectOtherProviders: true },
    });
    const decision = await f.dispatch(thread, ROOT);
    expect(decision).toMatchObject({ action: "reject" });
    expect((decision as { message: string }).message).toContain('"claude-code"');
  });
});

describe("startup sweep", () => {
  it("is off by default", async () => {
    const thread = root({ createdAt: 1, status: "idle" });
    const f = await fixture({ threads: [thread], execution: { thr_root: CHILD } });
    const service = f.harness.behavior.runService("startup-sweep");
    await new Promise((resolve) => setTimeout(resolve, 20));
    service.controller.abort();
    await service.done;
    expect(f.update).not.toHaveBeenCalled();
  });

  it("fixes idle threads and skips running ones when switched on", async () => {
    const idle = root({ id: "thr_idle", createdAt: 1, status: "idle" });
    const busy = root({ id: "thr_busy", createdAt: 1, status: "active" });
    const f = await fixture({
      threads: [idle, busy],
      execution: { thr_idle: CHILD, thr_busy: CHILD },
      settings: { includeExistingThreads: true },
    });
    const service = f.harness.behavior.runService("startup-sweep");
    await vi.waitFor(() => expect(f.update).toHaveBeenCalledTimes(1));
    service.controller.abort();
    await service.done;
    expect(f.update).toHaveBeenCalledWith({ threadId: "thr_idle", ...ROOT });
  });
});

describe("rule_get", () => {
  it("reports the rule to the composer", async () => {
    const f = await fixture();
    expect(await f.harness.behavior.callRpc("rule_get", null)).toEqual({
      enabled: true,
      providerId: "pi",
      root: ROOT,
      child: CHILD,
    });
  });

  it("reports the provider from settings", async () => {
    const f = await fixture({ settings: { providerId: "claude-code" } });
    expect(await f.harness.behavior.callRpc("rule_get", null)).toMatchObject({
      providerId: "claude-code",
    });
  });

  it("reports empty values on a fresh install, so the composer is left alone", async () => {
    const f = await fixture({ fresh: true });
    expect(await f.harness.behavior.callRpc("rule_get", null)).toEqual({
      enabled: true,
      providerId: "",
      root: { model: "", reasoningLevel: "" },
      child: { model: "", reasoningLevel: "" },
    });
  });
});

it("keeps saved model pairs, role routes and both policy switches across a partial edit and reload", async () => {
  const roleRoutes = "pi review,reviewer provider/check high\npi research provider/check medium";
  const f = await fixture({ settings: { roleRoutes, includeExistingThreads: true, rejectOtherProviders: true } });
  await f.harness.behavior.setSettings({ childReasoningLevel: "low" });
  const { harness } = await f.harness.lifecycle.reload(plugin);
  cleanup.push(() => harness.lifecycle.dispose());
  expect(await harness.behavior.callRpc("rule_get", null)).toEqual({
    enabled: true, providerId: "pi", root: ROOT, child: { ...CHILD, reasoningLevel: "low" },
  });
  const dispatch = harness.registrations.hooks["message.dispatch"]!;
  const routed = await dispatch(
    makeMessageDispatchHookContext({
      thread: child({ title: "Reviewer: patch" }),
      attempt: "start-turn",
      requestedExecution: {
        providerId: "pi", model: "provider/check", reasoningLevel: "high", serviceTier: "default", permissionMode: "full",
      },
    }),
  );
  expect(routed).toEqual({ action: "proceed" });
  // Rejecting on a pre-install thread requires both switches to have survived.
  const decision = await dispatch(
    makeMessageDispatchHookContext({
      thread: root({ createdAt: 1, providerId: "codex" }),
      attempt: "start-turn",
      requestedExecution: { providerId: "codex", ...ROOT, serviceTier: "default", permissionMode: "full" },
    }),
  );
  expect(decision).toMatchObject({ action: "reject" });
});
