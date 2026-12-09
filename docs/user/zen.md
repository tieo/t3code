# Zen

Zen shows everything that waits on you, one item at a time, from every machine you are connected to: questions agents asked, approvals, replies you have not read yet, and open requests you gave an agent. Answer the item in front and the next one takes its place.

## Open Zen

- **Sidebar** (web and desktop): the **Zen** button in the row at the bottom of the sidebar. Hide it in **Settings → General → Sidebar**.
- **Keyboard**: `mod+shift+.` opens Zen and leaves it again, `mod+shift+,` opens the overview. Change them in **Settings → Keybindings** (**Zen: Toggle**, **Zen: Overview**).
- **Command palette**: **Open Zen**.

`Esc` or the close button returns to where you were.

## Overview

The overview shows every session at once, each in one place, sorted by what it needs from you:

- **Needs you**: a question, an approval, a decision with its choices, something only you can do (with a link), or a sign-in that lapsed before you answered it. Decisions and approvals can be answered right in the row. A lapsed sign-in offers **Retry**, which asks its session for it again, and **Dismiss**. A step you finish on your phone, such as typing a code into a page an agent made for you, has one **Open** button and leaves by itself once the agent moves on or its expected time passes; its menu can dismiss it. A snoozed session still shows here while its agent waits on you.
- **New results**: a result or failure you have not seen yet. Once you have read it, it moves to **Quiet** when you leave the overview.
- **Owed you**: what you asked for and an agent still owes you, in your words, with its last progress and when the agent expects to be done. An item without progress for a day is marked. A request whose session was archived or deleted stays here, marked as such.
- **Running**: the session's current status and when it expects to finish.
- **Quiet**: everything else.

What a session's subagent tells you shows on that session's row, with the subagent named.

Open it from the button at the top of the thread list (its number counts what needs you and new results) or from the bar of a Zen card. Click or tap a row to go to that session's card; in the mobile app a row opens the thread, which keeps the session's open decisions, actions and unread results above the composer, with the same buttons. Click a time to see how it moved: when each step was expected and whether it held.

A time with `~` is the agent's estimate; a plain time is one T3 Code or the provider knows, such as a usage limit's reset. A time that has passed turns into a warning, and the agent is asked once to update it, in one message for everything of its session that passed. Usage limits show at the top, for every session.

### Read marks

A result shows how far it got: one check when the agent sent it, two grey checks when one of your devices received it, two coloured checks once you saw it. It counts as seen when at least half of it was on screen for a moment (longer for long text) while the window was in front. A push notification alone does not count, and seen on one device is seen on all of them. Agents see these marks; seeing a result never wakes an agent.

### Inferred results

T3 Code checks every turn that ended without telling you anything, using the model from **Settings → Text generation**, and counts how often each model forgets. When a model forgets often, results it left only in its last message show too, marked **Inferred**. **Not a result** removes one and counts against the check.

## Answer

- **Questions**: click an option, or press its number. With several questions in one message, answer each and press **Send**. An option the agent recommends comes first, with how sure the agent is when it said so.
- **Approvals**: **Approve**, **Always allow this session**, **Decline**, or **Cancel**. `Enter` never approves.
- **Replies and open requests**: **Done** marks the thread read, **Keep** pins it and marks it read, and **Remind me** snoozes it.
- **The text field** at the bottom answers a question that takes free text, or declines an approval with what the agent should do instead. When a thread asks several things at once, each shows as its own part of the item, oldest first, and the one marked beside it is the part you are in: the text field, the number keys and pins act on it. Click into another part to move there. A request that arrives later never moves you. When the part you are in takes no typed answer, or nothing waits, the text field sends your text to the thread as a message, and every question or approval stays open. The microphone next to it dictates, as in the composer.

An answered question or approval leaves the item at once; the item stays while anything else in it waits. One that ends another way shows how in its place: **Answered elsewhere**, **Cancelled** or **Expired**.

Answers go to the agent at once. **Done**, **Keep**, and snoozing can be undone with `mod+z` while the undo bar shows.

**Offline**: when the item's machine is not connected, an answer or a message waits on this device, marked with a clock, and goes out as soon as the machine is back, from any window of this browser, also after you reload or close the page. Pick the waiting option again, or press the cross next to waiting text, to take back what this window queued; notes pinned for it come back to the item. Once sending has started it may arrive, so it can no longer be taken back. When the machine refuses it, for example because the question was answered elsewhere, text you typed and notes pinned for it move to the thread's message box. Approvals wait for the connection.

**Not counted**: when a machine refuses an answer, a message, **Done**, **Keep** or **Remind me**, the item stays in Zen with what was not counted, also after it left the list and in every window of this browser, until you move past it. Its mark on the line at the top turns red.

**Drafts**: text you typed and notes you pinned but have not sent stay with their item when you reload the page.

## Move around

The line at the top holds one mark per waiting item; click a mark to go there, or use `←` and `→` (`j` and `k`). The grid button next to it opens the overview. Click the project name above an item to open the list at that project, or the arrow to open the thread.

| Key         | Action                                     |
| ----------- | ------------------------------------------ |
| `1` to `9`  | Pick an option in the part you are in      |
| `Enter`     | Send several answers, or mark a reply done |
| `/`         | Write in the text field                    |
| `s`         | Snooze the thread                          |
| `o`         | Open the thread                            |
| `f`         | Show a page full screen                    |
| `h`         | Drag the page around                       |
| `+` `-` `0` | Zoom in, zoom out, zoom to fit             |
| `[` `]`     | Previous or next state, or page            |
| `p`         | Pin a note on the page                     |

## Pages

When an agent showed pages with [HTML renders](./html-renders.md) in its latest turn, Zen shows them next to the item: zoom with `Ctrl` and the scroll wheel or a pinch, drag with the hand, go full screen, and flip between pages with the marks below.

- **States**: a mock that lists its states gets a switcher above it: step with the arrows or `[` and `]`, or pick one from the menu.
- **Pins**: press the pin button (`p`) and click a spot on the page. Write the note in the list of pinned notes beside your answer; the page shows it at its spot. The list also shows the text the note takes from the page (its title, state and what you clicked), as the agent reads it, apart from your note. Notes belong to the part you are in and go to the agent with its answer, or with your reply, **Done** or **Keep**; notes added after an answer that waits offline go with it too. With only notes and no text, send sends the notes alone. When the request ends without your answer, its notes move to the thread's message box.

Pages published by an older T3 Code show without states and pins.
