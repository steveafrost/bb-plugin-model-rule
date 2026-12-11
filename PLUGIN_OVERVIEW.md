## What you get

You choose one provider, a model and reasoning level for threads without a parent, and a second model and reasoning level for threads with a parent. From then on a thread runs on the pair its position calls for, whether you start it in the app, an agent starts it with `bb thread spawn`, or a skill, workflow or other plugin starts it.

## How it works

- **First turn.** Model Rule answers BB's `message.dispatch` check. A turn that would start on the wrong pair is held as a queued message for a moment, the message and the thread are retargeted, and the turn then starts on the right pair.
- **Thread events.** When a thread is created, unarchived, or gains or loses a parent, its model setting is corrected, so the model picker shows the rule.
- **New thread composer.** The provider, model and reasoning pickers are kept on the root pair.

## Settings

A new install does nothing. Set `providerId`, then `rootModel` with `rootReasoningLevel`, `childModel` with `childReasoningLevel`, or both pairs. A position with an empty pair is left alone.

`includeExistingThreads` also applies the rule to threads older than the install: at their next message, and to idle threads when the plugin starts. `rejectOtherProviders` refuses messages to threads on any other provider.

## Limits

- BB cannot change a thread's provider after creation. A thread on another provider is not moved. It is flagged in its plugin metadata and reported once through the Push Notifications plugin, if installed.
- A message that joins a running turn does not change that turn's model.
- "Send now" on a queued message skips the check.
- Archived and hidden threads are not touched.
- Needs BB 0.52 or later, and uses experimental BB hooks that can change between releases.
