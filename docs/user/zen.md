# Zen

Zen shows everything that waits on you, one item at a time, from every machine you are connected to: questions agents asked, approvals, replies you have not read yet, and open requests you gave an agent. Answer the item in front and the next one takes its place.

## Open Zen

- **Sidebar** (web and desktop): the **Zen** button in the row at the bottom of the sidebar. Hide it in **Settings → General → Sidebar**.
- **Keyboard**: `mod+shift+.` opens Zen and leaves it again. Change it in **Settings → Keybindings** (**Zen: Toggle**).
- **Command palette**: **Open Zen**.

`Esc` or the close button returns to where you were.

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

The line at the top holds one mark per waiting item; click a mark to go there, or use `←` and `→` (`j` and `k`). The number next to it opens the whole list, grouped by project. Click the project name above an item to open the list at that project, or the arrow to open the thread.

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
