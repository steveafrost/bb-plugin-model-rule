import { describe, expect, it } from "vitest";
import {
  isConfigured,
  judge,
  matches,
  skipReason,
  wantedExecution,
  type RuleSettings,
  type RuleThread,
} from "../rule";

const ROOT = { model: "provider/root-model", reasoningLevel: "high" };
const CHILD = { model: "provider/child-model", reasoningLevel: "medium" };
const settings: RuleSettings = {
  enabled: true,
  providerId: "pi",
  rootModel: ROOT.model,
  rootReasoningLevel: ROOT.reasoningLevel,
  childModel: CHILD.model,
  childReasoningLevel: CHILD.reasoningLevel,
  includeExistingThreads: false,
  rejectOtherProviders: false,
};
/** What a fresh install has: no provider and no models. */
const fresh: RuleSettings = {
  ...settings,
  providerId: "",
  rootModel: "",
  rootReasoningLevel: "",
  childModel: "",
  childReasoningLevel: "",
};

function thread(overrides: Partial<RuleThread> = {}): RuleThread {
  return {
    id: "thr_1",
    providerId: "pi",
    parentThreadId: null,
    archivedAt: null,
    deletedAt: null,
    visibility: "visible",
    createdAt: 2_000,
    ...overrides,
  };
}

describe("wantedExecution", () => {
  it("gives a thread without a parent the root pair", () => {
    expect(wantedExecution(null, settings)).toEqual(ROOT);
  });
  it("gives a thread with a parent the child pair", () => {
    expect(wantedExecution("thr_parent", settings)).toEqual(CHILD);
  });
  it("follows changed settings", () => {
    expect(
      wantedExecution(null, { ...settings, rootModel: "x/y", rootReasoningLevel: "low" }),
    ).toEqual({ model: "x/y", reasoningLevel: "low" });
  });
});

describe("isConfigured", () => {
  it("is false on a fresh install, for root and child threads", () => {
    expect(isConfigured(null, fresh)).toBe(false);
    expect(isConfigured("thr_parent", fresh)).toBe(false);
  });
  it("needs a provider", () => {
    expect(isConfigured(null, { ...settings, providerId: "" })).toBe(false);
    expect(isConfigured(null, { ...settings, providerId: "  " })).toBe(false);
  });
  it("needs the model and the level of the pair that applies", () => {
    expect(isConfigured(null, { ...settings, rootModel: "" })).toBe(false);
    expect(isConfigured(null, { ...settings, rootReasoningLevel: "" })).toBe(false);
    expect(isConfigured("thr_p", { ...settings, childModel: "" })).toBe(false);
    expect(isConfigured("thr_p", { ...settings, childReasoningLevel: "" })).toBe(false);
  });
  it("does not need the pair of the other position", () => {
    const rootOnly = { ...settings, childModel: "", childReasoningLevel: "" };
    expect(isConfigured(null, rootOnly)).toBe(true);
    expect(isConfigured("thr_p", rootOnly)).toBe(false);
    const childOnly = { ...settings, rootModel: "", rootReasoningLevel: "" };
    expect(isConfigured("thr_p", childOnly)).toBe(true);
    expect(isConfigured(null, childOnly)).toBe(false);
  });
});

describe("matches", () => {
  it("needs both the model and the level", () => {
    expect(matches(ROOT, ROOT)).toBe(true);
    expect(matches({ ...ROOT, reasoningLevel: "medium" }, ROOT)).toBe(false);
    expect(matches({ ...ROOT, model: "other" }, ROOT)).toBe(false);
    expect(matches(null, ROOT)).toBe(false);
    expect(matches({ model: null, reasoningLevel: null }, ROOT)).toBe(false);
  });
});

describe("skipReason", () => {
  it("applies to a new visible thread", () => {
    expect(skipReason(thread(), settings, 1_000)).toBeNull();
  });
  it("skips when the rule is off", () => {
    expect(skipReason(thread(), { ...settings, enabled: false }, 1_000)).toBe("disabled");
  });
  it("skips every thread on a fresh install", () => {
    expect(skipReason(thread(), fresh, 1_000)).toBe("unconfigured");
    expect(skipReason(thread({ parentThreadId: "thr_p" }), fresh, 1_000)).toBe("unconfigured");
  });
  it("skips when no provider is set", () => {
    expect(skipReason(thread(), { ...settings, providerId: "" }, 1_000)).toBe("unconfigured");
  });
  it("skips only the position whose pair is empty", () => {
    const rootOnly = { ...settings, childModel: "" };
    expect(skipReason(thread(), rootOnly, 1_000)).toBeNull();
    expect(skipReason(thread({ parentThreadId: "thr_p" }), rootOnly, 1_000)).toBe("unconfigured");
    const childOnly = { ...settings, rootReasoningLevel: "" };
    expect(skipReason(thread({ parentThreadId: "thr_p" }), childOnly, 1_000)).toBeNull();
    expect(skipReason(thread(), childOnly, 1_000)).toBe("unconfigured");
  });
  it("reports disabled before unconfigured", () => {
    expect(skipReason(thread(), { ...fresh, enabled: false }, 1_000)).toBe("disabled");
  });
  it("skips archived, deleted and hidden threads", () => {
    expect(skipReason(thread({ archivedAt: 5 }), settings, 1_000)).toBe("archived");
    expect(skipReason(thread({ deletedAt: 5 }), settings, 1_000)).toBe("deleted");
    expect(skipReason(thread({ visibility: "hidden" }), settings, 1_000)).toBe("hidden");
  });
  it("skips threads older than the install unless opted in", () => {
    const old = thread({ createdAt: 500 });
    expect(skipReason(old, settings, 1_000)).toBe("existing-thread");
    expect(
      skipReason(old, { ...settings, includeExistingThreads: true }, 1_000),
    ).toBeNull();
  });
});

describe("judge", () => {
  it("accepts a root thread on the root pair", () => {
    expect(judge(thread(), ROOT, settings, 1_000)).toEqual({ kind: "ok", wanted: ROOT });
  });
  it("updates a root thread on the child pair", () => {
    expect(judge(thread(), CHILD, settings, 1_000)).toEqual({ kind: "update", wanted: ROOT });
  });
  it("updates a child thread on the root pair", () => {
    expect(
      judge(thread({ parentThreadId: "thr_p" }), ROOT, settings, 1_000),
    ).toEqual({ kind: "update", wanted: CHILD });
  });
  it("updates when only the level differs", () => {
    expect(
      judge(thread(), { ...ROOT, reasoningLevel: "low" }, settings, 1_000).kind,
    ).toBe("update");
  });
  it("reports a thread on another provider", () => {
    expect(
      judge(thread({ providerId: "codex" }), ROOT, settings, 1_000),
    ).toEqual({ kind: "wrong-provider", wanted: ROOT });
  });
  it("follows the provider from settings", () => {
    const onClaude = { ...settings, providerId: "claude-code" };
    expect(
      judge(thread({ providerId: "claude-code" }), ROOT, onClaude, 1_000),
    ).toEqual({ kind: "ok", wanted: ROOT });
    expect(judge(thread({ providerId: "pi" }), ROOT, onClaude, 1_000)).toEqual({
      kind: "wrong-provider",
      wanted: ROOT,
    });
  });
  it("skips as unconfigured on a fresh install, whatever the provider", () => {
    expect(judge(thread(), ROOT, fresh, 1_000)).toEqual({
      kind: "skip",
      reason: "unconfigured",
    });
    expect(judge(thread({ providerId: "codex" }), null, fresh, 1_000)).toEqual({
      kind: "skip",
      reason: "unconfigured",
    });
  });
  it("skips as unconfigured when the pair that applies is incomplete", () => {
    expect(
      judge(thread(), CHILD, { ...settings, rootModel: "" }, 1_000),
    ).toEqual({ kind: "skip", reason: "unconfigured" });
    expect(
      judge(thread({ parentThreadId: "thr_p" }), ROOT, { ...settings, childReasoningLevel: "" }, 1_000),
    ).toEqual({ kind: "skip", reason: "unconfigured" });
  });
  it("treats a fork like any other thread", () => {
    expect(judge(thread(), CHILD, settings, 1_000).kind).toBe("update");
  });
  it("skips before it looks at the provider", () => {
    expect(
      judge(thread({ providerId: "codex", archivedAt: 1 }), null, settings, 1_000),
    ).toEqual({ kind: "skip", reason: "archived" });
  });
});
