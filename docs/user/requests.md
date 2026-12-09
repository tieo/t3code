# Requests

Requests lists what you asked agents for and what they told you about it, from every machine you are connected to. A result lands on the request it answers, so you read it where you asked for it, and a state that keeps changing, such as a deploy or a usage limit, gets one slot in the status strip with the time it ends.

## Open Requests

- **Sidebar** (web and desktop): **Requests**, next to **Zen**.
- **Command palette**: **Open Requests**.
- **Mobile**: **Requests** from the thread list.

Zen shows the same results on the open requests it brings up.

## What you see

- **Needs you**: a decision an agent cannot make for you, with its choices (the one it recommends first), or something only you can do, with a link to where you do it. Pick a choice and it goes to the agent as your reply. **Done** marks an action done. Both stay until you act.
- **Open**: your requests, each with the agent's latest result or failure on it. A request whose agent ended its last turn without telling you anything says so, with the start of that turn's last message.
- **New results**: results that answer no request.

## Read marks

Each result shows how far it got: one check when the agent sent it, two grey checks when one of your devices received it, two coloured checks once you saw it. A result counts as seen when at least half of it was on screen for a moment (longer for long text) while the window was in front and focused. A push notification alone does not count. Seen on one device is seen on all of them. Agents see these marks when they list your open requests; seeing a result never wakes an agent.

## Status strip

The strip at the top holds one slot per changing state. A slot shows when the state is expected to end: a plain time is one T3 Code or the provider knows, such as a usage limit's reset; a time with `~` is the agent's estimate. A slot past its time turns into a warning, and its agent is asked once to update it. Click a slot to see its earlier steps and how its time moved, open its thread, or dismiss it. A slot leaves when its state ends.

## Inferred results

T3 Code checks every turn that ended without telling you anything, using the model from **Settings → Text generation**, and counts how often each model forgets. When a model forgets often (more than one result turn in ten, or three times in a day that you had to ask), results it left only in its last message show here too, marked **Inferred** with a dashed outline. **Not a result** removes one and counts against the check. A model's inferred results stop showing after a week of rarely forgetting.
