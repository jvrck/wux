# Interactive submission frames

These are verbatim `tmux capture-pane -p -S -50` captures from Claude Code 2.1.353 and Codex CLI 0.177.4 on tmux 3.8a. Each case includes the intended literal in `input.txt`. The tests pass the capture through the same 50-line normalization as a live send.

- **short** and **whole** show a short turn and a three-line turn delivered to the backend.
- **head-lost** reproduces the incident shape at the input boundary. The first line of the intended literal was omitted from the paste delivered to the real TUI. The remaining two lines became one user turn.
- **held** shows a two-line draft with Enter withheld.
- **redraw** starts during the previous turn's working indicator. The draft is entered while that turn redraws and then submitted.
- **repeated** sends an identical earlier prompt again.
- **codex/stale-head-tail** sends only the tail immediately after an earlier complete turn with the same intended text.
- **codex/stale-repaint** starts in a 13-row pane with an identical earlier prompt in history. Only the last two lines of the repeat reach the composer. Expanding the pane to 30 rows exposes the older complete prompt. The second draft was never submitted.

The panes used a neutral scratch directory. Claude used a constant status line. No capture was edited.

The alignment captures show paragraph turns, repeated turns, a viewport resize,
and first sends from Claude Code 2.1.353 and Codex CLI 0.179.0. The Claude pane
went from 32 rows to 25 and back to 32. Tests labeled "composed from real rows"
slice these captures to replay a missing reply, a stale repaint, and late history.
The Codex welcome pairs cover an intact card and a disappearing animated card.

The Claude head-only case reuses the short-send capture pair verbatim. Its
intended literal includes a second line that never appeared in the user turn.

The Claude welcome-card fixture contains all three card rows, captured directly
with `tmux capture-pane -p -S 0 -E 2` in a private Claude Code 2.1.353 pane.
The growth test places that card between the old composer and the repainted
history. The Codex test uses the recorded first-send card twice in one frame.
