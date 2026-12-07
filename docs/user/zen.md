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
- **The text field** at the bottom answers a question that takes free text. Anywhere else it sends your text to the thread as a message: the question or approval stays open and moves behind the other items.

Answers go to the agent at once. **Done**, **Keep**, and snoozing can be undone with `mod+z` while the undo bar shows.

## Move around

The line at the top holds one mark per waiting item; click a mark to go there, or use `←` and `→` (`j` and `k`). The number next to it opens the whole list, grouped by project. Click the project name above an item to open the list at that project, or the arrow to open the thread.

| Key         | Action                                     |
| ----------- | ------------------------------------------ |
| `1` to `9`  | Pick an option                             |
| `Enter`     | Send several answers, or mark a reply done |
| `/`         | Write in the text field                    |
| `s`         | Snooze the thread                          |
| `o`         | Open the thread                            |
| `f`         | Show a page full screen                    |
| `h`         | Drag the page around                       |
| `+` `-` `0` | Zoom in, zoom out, zoom to fit             |
| `[` `]`     | Previous or next page                      |

## Pages

When an agent showed pages with [HTML renders](./html-renders.md) in its latest turn, Zen shows them next to the item: zoom with `Ctrl` and the scroll wheel or a pinch, drag with the hand, go full screen, and flip between pages with the marks below.
