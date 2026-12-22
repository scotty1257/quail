# Mode colors across quail

Approved by the owner on 2026-12-21 ("Use mode colors").

**Why.** quail web and the Quail app are teal-grey with one sparse plum accent. The owner wants pops of color
throughout. Each mode already has a color, shown only as a tag on the Conversations page; using it widely adds color
that also says which kind of conversation this is.

## Design

- **Home:** the selected mode, the message box's focus edge and Send take the mode's color, and follow the picker.
- **Conversation:** the mode icon, Send, the focus edge and the line that starts each exchange take its color.
- **Sidebar:** New is plum, Conversations blue, Projects green, Extensions amber. The selected page has a soft tint of
  its color. Each recent conversation has a small dot in its mode's color.
- **Empty pages and section headings:** icons sit on a small tinted tile.
- **Terminal:** the mode name in the status bar takes the matching color from Covey.

## Constraints

- Backgrounds, text, bubbles, links and approval buttons keep their colors. Red stays for errors and risky actions, so
  Code's rust moves toward orange.
- Words read at 4.5:1 or more, icons and edges at 3:1 or more, in light and dark. Tests measure it.
- Color is never the only signal: the mode's name stays in the icon's label or the row's accessible text.
- Colors are tokens in `web/src/astryx.css`; components set only which mode or page they are.

## Approaches

1. **Mode colors spread through the page. Chosen:** more color, and the color means something.
2. More plum in the same places: calmer, but less of a pop and it says nothing.
3. A brighter new palette: the largest change, and it replaces the Fjord look the owner settled on.

## Left to the builder

Exact values, dot and tile sizes, and which section headings have an icon to tile.
