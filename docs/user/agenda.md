# Agenda

Agenda shows everything that waits on you across machines: decisions agents asked you, results you have not seen or marked done, and open requests you gave an agent. It replaces the older per-thread Catch up panel.

## Open Agenda

- **Sidebar** (web and desktop): the **Agenda** button (clipboard-list icon) at the left of the footer utility row, next to Settings. It toggles the panel and shows as active while Agenda is open.
- **Command palette**: **Agenda**.
- **Keyboard**: the Agenda toggle keybinding, where bound.

The panel docks between the sidebar and the conversation, in the sidebar's colors. `Esc` walks back one level at a time: an open review, then an expanded item, then search, then the panel itself, which returns focus to the sidebar button.

## Use it

- **Scope**: **Project** (the open thread's project) or **All**. Filter by host and search when there is more than one environment.
- **Sections**: folded by type, with counts. Expand a section, then an item, to read its context, what changed, and the original request.
- **Review**: items that need you can be answered from the panel or stepped through with **Review**; a decide item opens its choices, an act item offers **Done** or **Mark as seen**, and a delivery that failed offers **Retry** in place.
- **Suggestions** (lightbulb): candidate items found for the current project, reviewed before they join the list.
- An answer or **Done** that the machine refuses stays visible with what was not counted, and typed text and pinned notes return to the item instead of vanishing.
