// Model Rule — root and child defaults, with optional per-provider routes
// for child title prefixes. No model is enforced on an unconfigured install.
//
// Three layers, strongest first:
//   1. `message.dispatch` hook: a turn that would start on the wrong model is
//      held as a queued row, the row and the thread are retargeted, and core
//      is asked to dispatch again. This is what covers a thread's FIRST turn.
//   2. `thread.created` / `experimental_thread.parentChanged` /
//      `thread.unarchived`: the thread setting is corrected so the picker
//      shows the rule and later turns start right.
//   3. app.tsx: the New thread composer's pickers are held on the root rule,
//      so UI threads are created on the rule's provider and the remembered project default is
//      rewritten with the rule on every UI submission.
import {
  defineRpcContract,
  type BbPluginApi,
  type MessageDispatchHookContext,
  type MessageDispatchHookDecision,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  judge,
  matches,
  parseRoleRoutes,
  resolveTarget,
  wantedExecution,
  type Execution,
  type RuleThread,
  type RuleSettings,
} from "./rule";

type DispatchContext = MessageDispatchHookContext;
type DispatchDecision = MessageDispatchHookDecision;

/** The thread facts this plugin reads; every BB thread DTO satisfies it. */
interface ThreadResponse extends RuleThread {
  title: string | null;
}

export const rpcContract = defineRpcContract({
  rule_get: {
    input: z.null(),
    output: z.object({
      enabled: z.boolean(),
      providerId: z.string(),
      root: z.object({ model: z.string(), reasoningLevel: z.string() }),
      child: z.object({ model: z.string(), reasoningLevel: z.string() }),
    }),
  },
});

/** Realtime channel app.tsx listens on to re-read the rule. */
export const RULE_CHANGED = "rule-changed";

const ENFORCE_FROM_KEY = "enforceFrom";
/** How often one thread's dispatch may be held before the plugin gives up. */
export const MAX_HOLDS_PER_DISPATCH = 3;
const HOLD_RECHECK_MS = 4_000;
const SWEEP_PAGE = 200;

const notifyOutput = z.object({ ok: z.literal(true) }).loose();

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default async function plugin(bb: BbPluginApi) {
  const settingsHandle = bb.settings.define({
    enabled: {
      type: "boolean",
      label: "Enforce model choices",
      description: "Set a provider, then enter a model and reasoning level for each thread type you want to manage.",
      default: true,
    },
    providerId: {
      type: "string",
      label: "Provider ID",
      description: "For example, pi, codex or claude-code.",
      experimental_schema: z.string().trim(),
      default: "",
    },
    rootModel: {
      type: "string",
      label: "Root model",
      description: "For threads without a parent.",
      experimental_schema: z.string().trim(),
      default: "",
    },
    rootReasoningLevel: {
      type: "string",
      label: "Root reasoning level",
      experimental_schema: z.string().trim(),
      default: "",
    },
    childModel: {
      type: "string",
      label: "Child model",
      description: "Default for threads with a parent at any depth, unless a role route matches.",
      experimental_schema: z.string().trim(),
      default: "",
    },
    childReasoningLevel: {
      type: "string",
      label: "Child reasoning level",
      experimental_schema: z.string().trim(),
      default: "",
    },
    roleRoutes: {
      type: "string",
      label: "Child roles by title prefix",
      description: "One line per route: provider role[,role] model level. Example: pi review,reviewer vendor/model high matches Review: or Reviewer: at any depth. Requires a child default.",
      experimental_multiline: true,
      experimental_schema: z.string().superRefine((value, ctx) => {
        try {
          parseRoleRoutes(value);
        } catch (error) {
          ctx.addIssue({ code: "custom", message: errorText(error) });
        }
      }),
      default: "",
    },
    includeExistingThreads: {
      type: "boolean",
      label: "Include existing threads",
      description: "Apply the rule to threads created before installation. At startup, check idle, unarchived threads.",
      default: false,
    },
    rejectOtherProviders: {
      type: "boolean",
      label: "Block messages on other providers",
      description: "When on, block other providers even if a role route matches. When off, flag unmatched providers but let the message through.",
      default: false,
    },
  });

  const readSettings = async (): Promise<RuleSettings> => {
    const raw = await settingsHandle.get();
    return {
      ...raw,
      roleRoutes: parseRoleRoutes(raw.roleRoutes),
      providerId: raw.providerId.trim(),
      rootModel: raw.rootModel.trim(),
      rootReasoningLevel: raw.rootReasoningLevel.trim(),
      childModel: raw.childModel.trim(),
      childReasoningLevel: raw.childReasoningLevel.trim(),
    };
  };

  // Threads older than the first load are left alone unless the user opts in.
  let enforceFrom = await bb.storage.kv.get<number>(ENFORCE_FROM_KEY);
  if (typeof enforceFrom !== "number") {
    enforceFrom = Date.now();
    await bb.storage.kv.set(ENFORCE_FROM_KEY, enforceFrom);
  }
  const cutoff = enforceFrom;

  /** Holds per thread for the dispatch in flight; cleared when it proceeds. */
  const holds = new Map<string, number>();
  /** Threads already flagged for a wrong provider in this load. */
  const flagged = new Set<string>();
  let disposed = false;
  bb.onDispose(() => {
    disposed = true;
    holds.clear();
    chains.clear();
  });

  async function setThreadExecution(
    threadId: string,
    wanted: Execution,
  ): Promise<boolean> {
    try {
      await bb.sdk.threads.update({
        threadId,
        model: wanted.model,
        reasoningLevel: wanted.reasoningLevel,
      });
      return true;
    } catch (error) {
      bb.log.warn(
        `could not set ${threadId} to ${wanted.model}/${wanted.reasoningLevel}: ${errorText(error)}`,
      );
      return false;
    }
  }

  /** Mark a thread the rule cannot fix: metadata, log line, one notification. */
  async function flagWrongProvider(
    thread: ThreadResponse,
    wanted: Execution,
    ruleProviderId: string,
  ): Promise<void> {
    if (flagged.has(thread.id)) return;
    flagged.add(thread.id);
    bb.log.warn(
      `${thread.id} runs on provider "${thread.providerId}", not "${ruleProviderId}"; BB cannot change a thread's provider, so the rule (${wanted.model}/${wanted.reasoningLevel}) is not applied`,
    );
    try {
      const existing = await bb.sdk.threads.getPluginMetadata({
        threadId: thread.id,
        pluginId: bb.pluginId,
      });
      const already =
        typeof existing === "object" &&
        existing !== null &&
        (existing as Record<string, unknown>).violation === "provider";
      await bb.sdk.threads.updatePluginMetadata({
        threadId: thread.id,
        pluginId: bb.pluginId,
        set: {
          violation: "provider",
          providerId: thread.providerId,
          wantedProviderId: ruleProviderId,
          wantedModel: wanted.model,
          wantedReasoningLevel: wanted.reasoningLevel,
        },
      });
      if (already) return;
    } catch (error) {
      bb.log.warn(`could not write metadata on ${thread.id}: ${errorText(error)}`);
    }
    try {
      await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: {
          title: `Model Rule: thread is not on ${ruleProviderId}`,
          body: `"${thread.title ?? thread.id}" runs on ${thread.providerId}. BB cannot move it to ${wanted.model}.`,
          threadId: thread.id,
        },
        outputSchema: notifyOutput,
      });
    } catch (error) {
      bb.log.warn(`could not notify about ${thread.id}: ${errorText(error)}`);
    }
  }

  /** One enforcement at a time per thread, so two events cannot interleave. */
  const chains = new Map<string, Promise<void>>();
  function enforceThread(event: { id: string }, why: string): Promise<void> {
    const threadId = event.id;
    const previous = chains.get(threadId) ?? Promise.resolve();
    const next = previous
      .then(() => enforceNow(threadId, why))
      .catch((error) =>
        bb.log.warn(`enforce failed on ${threadId}: ${errorText(error)}`),
      );
    chains.set(threadId, next);
    void next.finally(() => {
      if (chains.get(threadId) === next) chains.delete(threadId);
    });
    return next;
  }

  /**
   * Layer 2: correct the thread setting. Safe to call any number of times.
   * It reads the thread again: an event's copy can be older than a later
   * parent change.
   */
  async function enforceNow(threadId: string, why: string): Promise<void> {
    if (disposed) return;
    const settings = await readSettings();
    if (!settings.enabled) return;
    let thread: ThreadResponse;
    try {
      thread = await bb.sdk.threads.get({ threadId });
    } catch {
      return; // deleted, or discarded before its first turn
    }
    const verdict = resolveTarget(thread, settings, cutoff);
    if (verdict.kind === "wrong-provider") {
      await flagWrongProvider(thread, verdict.wanted, settings.providerId);
      return;
    }
    if (verdict.kind !== "target") return;
    let current;
    try {
      current = await bb.sdk.threads.defaultExecutionOptions({ threadId });
    } catch (error) {
      bb.log.warn(`could not read ${threadId}: ${errorText(error)}`);
      return;
    }
    if (matches(current, verdict.wanted)) return;
    if (await setThreadExecution(threadId, verdict.wanted)) {
      bb.log.info(
        `${why}: ${threadId} ${current?.model ?? "?"}/${current?.reasoningLevel ?? "?"} -> ${verdict.wanted.model}/${verdict.wanted.reasoningLevel}`,
      );
    }
  }

  /** Retarget every row this plugin holds on a thread, then wake core. */
  async function retargetHeldRows(threadId: string): Promise<void> {
    if (disposed) return;
    const settings = await readSettings();
    if (!settings.enabled) {
      await bb.experimental_hooks.recheck("message.dispatch");
      return;
    }
    let thread: ThreadResponse;
    try {
      thread = await bb.sdk.threads.get({ threadId });
    } catch {
      return;
    }
    // The rule was emptied, or the thread left it, while a row was held.
    const verdict = resolveTarget(thread, settings, cutoff);
    if (verdict.kind !== "target") {
      await bb.experimental_hooks.recheck("message.dispatch");
      return;
    }
    const { wanted } = verdict;
    await setThreadExecution(threadId, wanted);
    try {
      const rows = await bb.sdk.threads.queuedMessages.list({ threadId });
      for (const row of rows) {
        const mine =
          row.waitingOn?.kind === "plugin" &&
          row.waitingOn.pluginId === bb.pluginId;
        if (!mine || matches(row, wanted)) continue;
        await bb.sdk.threads.queuedMessages.update({
          threadId,
          queuedMessageId: row.id,
          expectedUpdatedAt: row.updatedAt,
          model: wanted.model,
          reasoningLevel: wanted.reasoningLevel,
        });
      }
    } catch (error) {
      bb.log.warn(`could not retarget queued rows on ${threadId}: ${errorText(error)}`);
    }
    await bb.experimental_hooks.recheck("message.dispatch");
  }

  // Layer 1: the admission checkpoint every message passes before it runs.
  async function decideDispatch(ctx: DispatchContext): Promise<DispatchDecision> {
    const thread = ctx.thread;
    const settings = await readSettings();
    // A message joining a running turn cannot change that turn's model.
    if (ctx.attempt === "join-turn") return { action: "proceed" };

    const verdict = judge(thread, ctx.requestedExecution, settings, cutoff);
    if (verdict.kind === "wrong-provider") {
      if (settings.rejectOtherProviders) {
        return {
          action: "reject",
          message: `Model Rule: this thread runs on "${thread.providerId}". The rule needs "${settings.providerId}" (${verdict.wanted.model}). Start a new thread on "${settings.providerId}", or turn off the rejectOtherProviders setting.`,
        };
      }
      void flagWrongProvider(thread, verdict.wanted, settings.providerId);
      return { action: "proceed" };
    }
    if (verdict.kind !== "update") {
      holds.delete(thread.id);
      return { action: "proceed" };
    }

    const count = (holds.get(thread.id) ?? 0) + 1;
    if (count > MAX_HOLDS_PER_DISPATCH) {
      holds.delete(thread.id);
      bb.log.error(
        `${thread.id}: gave up after ${MAX_HOLDS_PER_DISPATCH} holds; the turn starts on ${ctx.requestedExecution.model}/${ctx.requestedExecution.reasoningLevel}, not ${verdict.wanted.model}/${verdict.wanted.reasoningLevel}`,
      );
      return { action: "proceed" };
    }
    holds.set(thread.id, count);
    bb.log.info(
      `held ${thread.id} (attempt ${count}): ${ctx.requestedExecution.model}/${ctx.requestedExecution.reasoningLevel} -> ${verdict.wanted.model}/${verdict.wanted.reasoningLevel}`,
    );
    // A re-attempt already has its rows; a first attempt gets its row after
    // this returns, and `message.queued` retargets it.
    if (ctx.queuedMessages.length > 0) {
      void retargetHeldRows(thread.id).catch((error) =>
        bb.log.warn(`retarget failed on ${thread.id}: ${errorText(error)}`),
      );
    }
    return {
      action: "wait",
      reason: `Model Rule: switching to ${verdict.wanted.model} (${verdict.wanted.reasoningLevel})`,
      recheckAt: Date.now() + HOLD_RECHECK_MS,
    };
  }

  // A throwing hook fails the user's message, so this one never throws.
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    try {
      return await decideDispatch(ctx);
    } catch (error) {
      bb.log.error(`dispatch check failed on ${ctx.thread.id}: ${errorText(error)}`);
      return { action: "proceed" };
    }
  });

  bb.events.on("message.queued", async ({ entry }) => {
    const mine =
      entry.waitingOn?.kind === "plugin" &&
      entry.waitingOn.pluginId === bb.pluginId;
    if (!mine) return;
    await retargetHeldRows(entry.threadId);
  });

  bb.events.on("thread.created", ({ thread }) => enforceThread(thread, "created"));
  bb.events.on("experimental_thread.parentChanged", ({ thread }) =>
    enforceThread(thread, "parent changed"),
  );
  bb.events.on("thread.unarchived", ({ thread }) =>
    enforceThread(thread, "unarchived"),
  );
  bb.events.on("thread.deleted", ({ thread }) => {
    holds.delete(thread.id);
    flagged.delete(thread.id);
  });

  /** Optional: idle, unarchived, visible threads only. */
  async function sweep(): Promise<number> {
    let checked = 0;
    for (let offset = 0; !disposed; offset += SWEEP_PAGE) {
      const page = await bb.sdk.threads.list({
        archived: false,
        limit: SWEEP_PAGE,
        offset,
      });
      for (const thread of page) {
        if (disposed) break;
        if (thread.status !== "idle") continue;
        checked += 1;
        await enforceThread(thread, "sweep");
      }
      if (page.length < SWEEP_PAGE) break;
    }
    return checked;
  }

  bb.background.service("startup-sweep", {
    async start(signal) {
      const settings = await readSettings();
      if (
        settings.enabled &&
        settings.providerId !== "" &&
        settings.includeExistingThreads &&
        !signal.aborted
      ) {
        try {
          bb.log.info(`startup sweep checked ${await sweep()} idle threads`);
        } catch (error) {
          bb.log.warn(`startup sweep failed: ${errorText(error)}`);
        }
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  });

  settingsHandle.onChange(() => {
    bb.realtime.publish(RULE_CHANGED, null);
    // A changed rule may release or redirect rows this plugin holds.
    void bb.experimental_hooks.recheck("message.dispatch").catch(() => {});
  });

  bb.rpc.register(rpcContract, {
    async rule_get() {
      const settings = await readSettings();
      return {
        enabled: settings.enabled,
        providerId: settings.providerId,
        root: wantedExecution(null, settings),
        child: wantedExecution("parent", settings),
      };
    },
  });

  const loaded = await readSettings();
  bb.log.info(
    loaded.providerId === ""
      ? "loaded; no provider is set, so nothing is enforced"
      : `loaded; enforcing "${loaded.providerId}" threads created after ${new Date(cutoff).toISOString()}`,
  );
}
