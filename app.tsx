// Model Rule frontend: holds the New thread composer's pickers on the root
// rule (the provider, root model and reasoning level from the settings). The
// New thread composer only creates threads without a parent, so the root rule
// is always the right one.
//
// This is the only layer that can pick the PROVIDER, because BB cannot change
// a thread's provider after creation. It also makes the picker show the rule,
// and each UI submission then rewrites BB's remembered project default with it.
import { useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  useComposer,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";

interface Rule {
  enabled: boolean;
  providerId: string;
  root: { model: string; reasoningLevel: string };
}

/** Attempts per composer and rule before leaving the pickers alone. */
const MAX_ATTEMPTS = 5;

let lastKnownRule: Rule | null = null;

function RootRuleKeeper() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const [rule, setRule] = useState<Rule | null>(lastKnownRule);
  const [version, setVersion] = useState(0);
  const attempts = useRef<{ key: string; count: number }>({ key: "", count: 0 });

  useEffect(() => {
    let live = true;
    rpc.call("rule_get").then(
      (next) => {
        lastKnownRule = next;
        if (live) setRule(next);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [rpc, version]);
  useRealtime("rule-changed", () => setVersion((current) => current + 1));

  const selection = composer.selection;
  const providerId = selection?.providerId;
  const model = selection?.model;
  const reasoningLevel = selection?.reasoningLevel;
  const scopeKind = composer.scope.kind;

  useEffect(() => {
    if (rule === null || !rule.enabled || scopeKind !== "new-thread") return;
    // Unconfigured: a fresh install leaves the composer alone.
    if (
      rule.providerId === "" ||
      rule.root.model === "" ||
      rule.root.reasoningLevel === ""
    ) {
      return;
    }
    if (selection === null) return;
    if (
      providerId === rule.providerId &&
      model === rule.root.model &&
      reasoningLevel === rule.root.reasoningLevel
    ) {
      attempts.current.count = 0;
      return;
    }
    const key = `${composer.key}|${rule.providerId}|${rule.root.model}|${rule.root.reasoningLevel}`;
    if (attempts.current.key !== key) attempts.current = { key, count: 0 };
    // A provider or model this machine does not offer is ignored by the
    // composer; stop instead of fighting the picker forever.
    if (attempts.current.count >= MAX_ATTEMPTS) return;
    attempts.current.count += 1;
    composer
      .setSelection({
        providerId: rule.providerId,
        model: rule.root.model,
        reasoningLevel: rule.root.reasoningLevel,
      })
      .catch(() => {});
  }, [composer, rule, scopeKind, selection, providerId, model, reasoningLevel]);

  return null;
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "root-rule",
    scopes: ["new-thread"],
    actions: [{ id: "keeper", component: RootRuleKeeper }],
  });
});
