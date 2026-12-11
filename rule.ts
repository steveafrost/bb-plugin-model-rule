// The model rule itself, with no BB calls, so tests can cover every branch.

export interface RuleSettings {
  enabled: boolean;
  /** The provider the rule applies to. BB cannot change a thread's provider. */
  providerId: string;
  rootModel: string;
  rootReasoningLevel: string;
  childModel: string;
  childReasoningLevel: string;
  includeExistingThreads: boolean;
  rejectOtherProviders: boolean;
}

export interface Execution {
  model: string;
  reasoningLevel: string;
}

/** The thread facts the rule reads; a subset of BB's thread DTO. */
export interface RuleThread {
  id: string;
  providerId: string;
  parentThreadId: string | null;
  archivedAt: number | null;
  deletedAt: number | null;
  visibility: string;
  createdAt: number;
}

export type Verdict =
  | { kind: "skip"; reason: SkipReason }
  | { kind: "wrong-provider"; wanted: Execution }
  | { kind: "ok"; wanted: Execution }
  | { kind: "update"; wanted: Execution };

export type SkipReason =
  | "disabled"
  | "unconfigured"
  | "archived"
  | "deleted"
  | "hidden"
  | "existing-thread";

/** A thread with any parent, at any depth, is a child. */
export function wantedExecution(
  parentThreadId: string | null,
  settings: RuleSettings,
): Execution {
  return parentThreadId === null
    ? { model: settings.rootModel, reasoningLevel: settings.rootReasoningLevel }
    : {
        model: settings.childModel,
        reasoningLevel: settings.childReasoningLevel,
      };
}

/**
 * Whether the settings name a provider and a full pair for this position.
 * A fresh install has neither, and must change nothing.
 */
export function isConfigured(
  parentThreadId: string | null,
  settings: RuleSettings,
): boolean {
  const wanted = wantedExecution(parentThreadId, settings);
  return (
    settings.providerId.trim() !== "" &&
    wanted.model.trim() !== "" &&
    wanted.reasoningLevel.trim() !== ""
  );
}

export function matches(
  current: { model: string | null; reasoningLevel: string | null } | null,
  wanted: Execution,
): boolean {
  return (
    current !== null &&
    current.model === wanted.model &&
    current.reasoningLevel === wanted.reasoningLevel
  );
}

/**
 * Whether the rule applies to this thread at all. `enforceFrom` is when the
 * plugin was first loaded: older threads are left alone unless
 * `includeExistingThreads` is on.
 */
export function skipReason(
  thread: RuleThread,
  settings: RuleSettings,
  enforceFrom: number,
): SkipReason | null {
  if (!settings.enabled) return "disabled";
  if (!isConfigured(thread.parentThreadId, settings)) return "unconfigured";
  if (thread.deletedAt !== null) return "deleted";
  if (thread.archivedAt !== null) return "archived";
  if (thread.visibility !== "visible") return "hidden";
  if (!settings.includeExistingThreads && thread.createdAt < enforceFrom) {
    return "existing-thread";
  }
  return null;
}

export function judge(
  thread: RuleThread,
  current: { model: string | null; reasoningLevel: string | null } | null,
  settings: RuleSettings,
  enforceFrom: number,
): Verdict {
  const reason = skipReason(thread, settings, enforceFrom);
  if (reason !== null) return { kind: "skip", reason };
  const wanted = wantedExecution(thread.parentThreadId, settings);
  if (thread.providerId !== settings.providerId) {
    return { kind: "wrong-provider", wanted };
  }
  return matches(current, wanted)
    ? { kind: "ok", wanted }
    : { kind: "update", wanted };
}
