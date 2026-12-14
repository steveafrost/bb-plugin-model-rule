# Model Rule

A [BB](https://getbb.app) plugin that keeps every thread on the model its
position calls for, whoever creates the thread:

- a thread **without a parent** runs the root model and reasoning level;
- a thread **with a parent**, at any depth, uses its title's role if you
  configured one for its provider. Otherwise the child default applies on
  your selected provider.

You choose the provider and both pairs. A typical setup puts a strong model on
the threads you talk to and a cheaper one on the subagents they start. Model
flags on `bb thread spawn`, a skill, a workflow or another plugin do not
override the rule.

## Install

```sh
bb plugin install https://github.com/steveafrost/bb-plugin-model-rule
```

A new install does nothing until you configure it.

## Configure

Use Settings → Installed plugins → Model Rule, or the CLI:

```sh
bb plugin config model-rule set providerId pi
bb plugin config model-rule set rootModel provider/root-model
bb plugin config model-rule set rootReasoningLevel high
bb plugin config model-rule set childModel provider/child-model
bb plugin config model-rule set childReasoningLevel medium
bb plugin config model-rule            # show the settings
```

Use the provider ID and model IDs your BB offers, as the model picker and
`bb thread spawn --provider … --model …` name them.

### Optional child roles

Set `roleRoutes` to one line per route: `provider role[,alias] model level`.
Use IDs from `bb provider models <provider>`. For example:

```sh
bb plugin config model-rule set roleRoutes 'pi implementation,implement vendor/code high
pi debug,complex-debugging vendor/debug high
pi review,reviewer vendor/check high
pi research vendor/check medium'
```

Use `--title "Review: checkout totals"` when you spawn a child. Only the
text before the first colon counts. Case doesn't matter. Spaces in the
prefix become hyphens, so `Complex debugging:` matches `complex-debugging`.
Use each prefix only once per provider. The plugin checks the current title
at dispatch, so keep the prefix when you rename a thread. Remove the prefix
to return to normal provider rules on the next turn.

Set the provider and both child defaults first. A route can opt a specific
role on another provider into enforcement using that provider's model ID.
It never switches providers. `rejectOtherProviders` takes priority.
Clear `roleRoutes` to go back to just the root and child defaults.

### Settings

- `enabled` (default `true`): on/off switch for the whole plugin.
- `providerId` (default empty): the provider the rule applies to, for example
  `pi`, `codex` or `claude-code`. Empty: the plugin does nothing.
- `rootModel` / `rootReasoningLevel` (default empty): the pair for threads
  without a parent. If either is empty, root threads are left alone.
- `childModel` / `childReasoningLevel` (default empty): the pair for threads
  with a parent. If either is empty, child threads are left alone.
- `includeExistingThreads` (default `false`): also apply the rule to threads
  created before the plugin was first loaded, at their next message and in a
  startup sweep of idle, unarchived threads.
- `rejectOtherProviders` (default `false`): refuse messages to threads on a
  provider other than `providerId`. Off: flag them only.

## How it works

1. **Dispatch hook (`message.dispatch`).** BB asks the plugin before every
   message runs. When a turn would start on the wrong pair, the plugin answers
   `wait`. BB queues the message; the plugin sets the right model and level on
   that queued message and on the thread, then asks BB to dispatch again. The
   turn starts on the right model. This covers the first turn of a thread and
   every later turn.
2. **Thread events.** On `thread.created`, `experimental_thread.parentChanged`
   and `thread.unarchived`, the plugin corrects the thread setting, so the
   model picker shows the rule. Work is serialized per thread and reads the
   thread again, so quick parent changes settle on the last state.
3. **New thread composer.** The composer's provider, model and reasoning
   pickers are held on the root pair. The New thread composer only makes
   threads without a parent. This is the only layer that can choose the
   provider. Each submission from the app also rewrites BB's remembered
   project default with the root pair, so the next composer opens on it.

## Behavior to know

- **Unconfigured.** With no `providerId`, or with an empty model or level in
  the pair for a thread's position, the plugin changes nothing for that thread
  and leaves the composer alone.
- **Existing threads.** Threads created before the first load are not touched
  unless `includeExistingThreads` is on.
- **Archived threads** are never touched. An unarchived thread is checked again.
- **Hidden threads** (helper threads other plugins run in the background) are
  skipped. Their owner picked their model on purpose.
- **Forks.** BB gives a fork no parent, even a fork of a child thread, so a
  fork is a root thread and runs the root pair.
- **A message that joins a running turn** is let through. A running turn's
  model cannot change.
- **No loops.** Every check compares before it writes. A dispatch is held at
  most three times; after that it proceeds and the log has an error line.

## Limits

- **Provider.** BB cannot change a thread's provider after creation. The New
  thread composer is held on `providerId`, but `bb thread spawn --provider
  <other>`, a plugin or an automation can still create a thread on another
  provider. Unless a role route applies, the plugin then writes `violation: "provider"` to the thread's
  `model-rule` plugin metadata, logs a warning, and sends one notification
  through the Push Notifications plugin when it is installed. With
  `rejectOtherProviders` on, the first message is refused instead and BB
  discards the new thread. That blocks every thread on another provider, so it
  is off by default.
- **Send now.** "Send now" on a queued message skips dispatch hooks.
- **Plugin off.** While the plugin is disabled or BB is in plugin safe mode,
  nothing is enforced and missed events are not replayed.
- **Experimental APIs.** The plugin uses BB's experimental dispatch hook and
  parent-changed event, which can change between BB releases. It needs BB
  0.52 or later.

## Develop

```sh
npm install --include=dev
npm test
npm run typecheck
bb plugin build
bb plugin install .         # or: bb plugin reload model-rule
bb plugin logs model-rule -n 20
```

## License

[MIT](./LICENSE)
