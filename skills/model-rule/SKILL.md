---
name: model-rule
description: Explains and configures the Model Rule plugin, which keeps threads without a parent on one model and threads with a parent on another. Use when a thread's model changed by itself, a message shows "Model Rule: switching to ...", a spawn is refused with "Model Rule", or the user asks to set, change or turn off the thread model rule.
---

# Model Rule

The plugin sets the model of a thread from its position:

- no parent: the root pair (`rootModel`, `rootReasoningLevel`);
- any parent, at any depth: the child pair (`childModel`, `childReasoningLevel`).

A child title of the form `Role: scope` can override the child pair. Check
`roleRoutes` for lines of the form `provider role[,alias] model level`.
Match the current prefix before the first colon, ignoring case and replacing
spaces with hyphens. Keep the prefix on renames. Never guess from the prompt.
Root threads ignore prefixes. Both child defaults must be configured.

The default rule applies to threads on `providerId`. An explicit role route
can cover a second provider unless `rejectOtherProviders` is on. Run
`bb plugin config model-rule` to see the current values.

Model flags on `bb thread spawn` do not override the rule. A turn on the wrong
model is queued for a moment with the reason "Model Rule: switching to ...",
then runs on the right one. You do not need to retry or pass flags.

A new install has no provider and no models, and changes nothing. A position
whose model or reasoning level is empty is also left alone.

## Commands

- `bb plugin config model-rule`: show the settings.
- `bb plugin config model-rule set providerId <id>`: set the provider, for
  example `pi`, `codex` or `claude-code`.
- `bb plugin config model-rule set rootModel <id>`: set one value of a pair
  (`rootModel`, `rootReasoningLevel`, `childModel`, `childReasoningLevel`).
- `bb plugin config model-rule set enabled false`: turn the rule off.
- `bb plugin config model-rule set includeExistingThreads true`: also apply
  the rule to threads older than the plugin.
- `bb plugin config model-rule set rejectOtherProviders true`: refuse
  messages to threads on another provider.
- `bb plugin logs model-rule -n 20`: see what was held, changed or flagged.

## Limits

- A thread on another provider without a matching route is flagged in its `model-rule` plugin metadata (`violation: "provider"`), not
  moved.
- Archived and hidden threads are not touched.
- Change settings only when the user asks.
