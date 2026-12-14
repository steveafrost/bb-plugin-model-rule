// The model rule itself, with no BB calls, so tests can cover every branch.

export interface RuleSettings {
  enabled: boolean;
  /** Default provider. A role can explicitly name another provider. */
  providerId: string;
  rootModel: string;
  rootReasoningLevel: string;
  childModel: string;
  childReasoningLevel: string;
  roleRoutes?: ReadonlyMap<string, Execution>;
  includeExistingThreads: boolean;
  rejectOtherProviders: boolean;
}

export interface Execution {
  model: string;
  reasoningLevel: string;
}

/** One provider, comma-separated title prefixes, model and level per line. */
export function parseRoleRoutes(value: string): Map<string, Execution> {
  const routes = new Map<string, Execution>();
  for (const [index, line] of value.split("\n").entries()) {
    if (!line.trim()) continue;
    const fields = line.trim().split(/\s+/);
    const [providerId, prefixes, model, reasoningLevel] = fields;
    if (fields.length !== 4 || !/^[\w-]+(?:,[\w-]+)*$/.test(prefixes)) {
      throw new Error(`Line ${index + 1}: expected provider role[,role] model level`);
    }
    for (const role of prefixes.toLowerCase().split(",")) {
      const key = `${providerId} ${role}`;
      if (routes.has(key)) {
        throw new Error(`Line ${index + 1}: duplicate role ${role} for ${providerId}`);
      }
      routes.set(key, { model, reasoningLevel });
    }
  }
  return routes;
}

/** The thread facts the rule reads; a subset of BB's thread DTO. */
export interface RuleThread {
  id: string;
  providerId: string;
  parentThreadId: string | null;
  title?: string | null;
  archivedAt: number | null;
  deletedAt: number | null;
  visibility: string;
  createdAt: number;
}

type NoTarget =
  | { kind: "skip"; reason: SkipReason }
  | { kind: "wrong-provider"; wanted: Execution };

export type Verdict =
  | NoTarget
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

export function resolveTarget(
  thread: RuleThread,
  settings: RuleSettings,
  enforceFrom: number,
): NoTarget | { kind: "target"; wanted: Execution } {
  const reason = skipReason(thread, settings, enforceFrom);
  if (reason !== null) return { kind: "skip", reason };
  // Only an explicit child title prefix selects a role. Never infer it from
  // prompt text, the parent's role or the requested model.
  const sameProvider = thread.providerId === settings.providerId;
  if (thread.parentThreadId !== null && (sameProvider || !settings.rejectOtherProviders)) {
    const prefix = thread.title?.match(/^([^:]+):/)?.[1];
    if (prefix) {
      const role = prefix.trim().toLowerCase().replace(/\s+/g, "-");
      const route = settings.roleRoutes?.get(`${thread.providerId} ${role}`);
      if (route) return { kind: "target", wanted: route };
    }
  }
  const wanted = wantedExecution(thread.parentThreadId, settings);
  return sameProvider ? { kind: "target", wanted } : { kind: "wrong-provider", wanted };
}

export function judge(
  thread: RuleThread,
  current: { model: string | null; reasoningLevel: string | null } | null,
  settings: RuleSettings,
  enforceFrom: number,
): Verdict {
  const target = resolveTarget(thread, settings, enforceFrom);
  if (target.kind !== "target") return target;
  const { wanted } = target;
  return matches(current, wanted)
    ? { kind: "ok", wanted }
    : { kind: "update", wanted };
}
