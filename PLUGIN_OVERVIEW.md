## Overview

Provider Limits brings every AI subscription quota into one customizable BB sidebar footer widget and `bb provider-limits` CLI command. It automatically discovers every installed BB usage-reporting plugin and includes native multi-window quota collection for Antigravity accounts.

## Key Capabilities

- **Multi-machine aggregation:** View quotas across every online BB machine at once—such as a local desktop and remote Linux server—or switch to a single host at any time.
- **Full Antigravity quota breakdown:** Reads all four Antigravity quota windows (`5h · Gemini`, `7d · Gemini`, `5h · Claude/GPT`, and `7d · Claude/GPT`) plus tier labels directly on each host without requiring headless CLI print checks.
- **Universal provider discovery:** Dynamically collects limits from Codex, Claude Code, OpenCode, Cursor, and any future plugin implementing `provider-usage.v1` RPCs.
- **Per-provider, per-account, and per-line controls:** Use Settings to auto-hide unsubscribed providers (while keeping their icon tab in the card header), toggle specific accounts, or show only selected quota windows.
- **CLI & real-time updates:** Run `bb provider-limits --json` from any terminal or agent thread, or refresh live from the sidebar card.
