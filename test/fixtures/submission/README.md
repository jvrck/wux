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

The fix-round-1 directory contains raw private-pane captures from Claude Code
2.1.353 and Codex CLI 0.179.0. Both received the same two-paragraph prompt
and repeated short prompts. The Claude resize went from 32 rows to 25 and
back to 32. Two tests explicitly compose a missing reply and a clear with a
partial repaint from those recorded rows. The files remain byte-for-byte captures.

The Codex welcome captures show a first turn below an intact card and a first
turn after the animated card disappears. The intact-card pair came from the
round-one live tally. The paragraph and repeated-turn captures came from
fresh sessions during the fix round.
