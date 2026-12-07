# Provider Limits

A BB plugin that monitors subscription and quota limits across all discovered AI usage providers and connected BB machines in one customizable sidebar widget and CLI command.

## Features

- **Universal provider discovery:** Automatically discovers any enabled BB provider exposing `provider-usage.v1` usage RPCs (Codex, OpenCode, Claude Code, Cursor, and future plugins) without hardcoding provider IDs.
- **Native multi-window Antigravity collector:** Queries Antigravity quota endpoints directly on every connected host to display `5h · Gemini`, `7d · Gemini`, `5h · Claude/GPT`, and `7d · Claude/GPT` windows with reset timers and subscription tier badges.
- **Multi-machine support:** Aggregate accounts across all connected machines (`All` mode) or restrict output to the selected machine.
- **Fine-grained Settings checkboxes:** Auto-hide unavailable providers from the card and its header tabs, and toggle visibility for individual providers, accounts, and quota rows.
- **CLI integration:** Inspect limits via `bb provider-limits [--machine <name-or-id>] [--all] [--refresh] [--json]`.

## Development

```bash
npm run typecheck
npm test
bb plugin build
bb plugin publish --check
```

## Notes

- Requires active local credentials on each connected host for the providers you want to monitor.
- To avoid showing two usage cards in the sidebar footer, you can optionally disable BB's built-in **Provider usage** display plugin in Settings (leave your agent plugins enabled).

## License

MIT, see [LICENSE](LICENSE).
