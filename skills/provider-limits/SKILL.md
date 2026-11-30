---
name: provider-limits
description: Check subscription usage quotas across Antigravity, Codex, OpenCode, and other BB providers across connected machines via the bb provider-limits CLI.
---

# Provider Limits CLI

Use `bb provider-limits` to inspect active subscription quotas and reset countdowns across all connected BB hosts and discovered usage plugins.

## Commands

- Show currently visible providers, accounts, and quota windows:
  `bb provider-limits`
- Show machine-readable JSON output:
  `bb provider-limits --json`
- Show all discovered providers including hidden or unavailable ones:
  `bb provider-limits --all --json`
- Filter to one connected machine by name or host ID:
  `bb provider-limits --machine <host-name-or-id> --json`
- Bypass the 60-second server cache and fetch live quota values:
  `bb provider-limits --refresh --json`
