# Contributing to wux

Thanks for your interest in wux — a small, single-binary CLI that wraps durable
tmux sessions for `shell`, `claude`, `codex`, and `grok` agent workers. Issues and pull
requests are welcome.

## Development

wux is a [Bun](https://bun.sh) + TypeScript project. You need Bun `>=1.3.9` and
`tmux` on your `PATH`.

```bash
bun install
bun run typecheck   # tsc --noEmit (strict) — the only static check
bun test            # full suite (isolates its own private tmux server and exercises the filesystem)
bun run wux -- --help
```

- See [docs/running.md](docs/running.md) for running from source and
  [docs/building.md](docs/building.md) for compiling a standalone binary.
- The architecture, key invariants, and conventions are documented in
  [CLAUDE.md](CLAUDE.md).
- Bun reports tmux-dependent tests as skipped when `tmux` is absent. Install `tmux` to run
  the full suite locally. The suite removes inherited tmux client variables and
  creates a private tmux socket root itself, so `bun test` is safe to run inside
  tmux without an external wrapper.

## Pull requests

- Keep changes focused — one logical change per PR.
- Use [Conventional Commits](https://www.conventionalcommits.org) for commit and PR
  titles (`feat:`, `fix:`, `chore:`, `docs:`).
- `bun run typecheck` and `bun test` must pass.
- Update the docs alongside any behavior change, and keep
  [docs/commands.md](docs/commands.md) in sync with the command surface.

## Reporting bugs and security issues

- Bugs and feature requests: open a [GitHub issue](https://github.com/jvrck/wux/issues).
  Use the issue chooser templates, fill in all nine sections in order, give the
  issue a `type:` title, and keep it to one unit of work.
- Security vulnerabilities: please follow [SECURITY.md](SECURITY.md) and report
  privately — do not open a public issue.

## License

By contributing, you agree that your contributions are licensed under the project's
[MIT License](LICENSE).
