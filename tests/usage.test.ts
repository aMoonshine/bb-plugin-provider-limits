import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  normalizeQuotaWindows,
  readAntigravityUsage,
  resolveAccountEmail,
} from "../antigravity-usage.ts";
import {
  buildAccountToggleKey,
  buildWindowKey,
  DEFAULT_PREFERENCES,
  filterVisibleObservations,
  normalizeExternalWindows,
  reconcileAntigravityObservations,
  selectObservationsForScope,
  type AccountObservation,
} from "../limits-model.ts";

function makeJwtWithEmail(email: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ email })).toString("base64url");
  return `${header}.${payload}.sig`;
}

function makeObservation(
  overrides: Partial<AccountObservation> = {},
): AccountObservation {
  const providerId = overrides.providerId ?? "codex";
  return {
    resourceKey: overrides.resourceKey ?? `${providerId}:default`,
    providerId,
    providerName: overrides.providerName ?? providerId,
    logoUrl: overrides.logoUrl ?? null,
    icon: overrides.icon ?? null,
    iconTint: overrides.iconTint ?? null,
    sourcePluginId: overrides.sourcePluginId ?? `bb--${providerId}`,
    hostId: "hostId" in overrides ? overrides.hostId ?? null : "host_1",
    hostName: "hostName" in overrides ? overrides.hostName ?? null : "Desktop",
    accountKey:
      "accountKey" in overrides ? overrides.accountKey ?? null : "user@example.com",
    accountEmail:
      "accountEmail" in overrides
        ? overrides.accountEmail ?? null
        : "user@example.com",
    accountLabel: overrides.accountLabel ?? "Desktop",
    planLabel: overrides.planLabel ?? "Pro",
    status: overrides.status ?? "ok",
    errorMessage: overrides.errorMessage ?? null,
    observedAt: overrides.observedAt ?? 1_700_000_000_000,
    windows: overrides.windows ?? [],
  };
}

test("resolveAccountEmail reads direct email and JWT payload", () => {
  assert.equal(resolveAccountEmail(null), null);
  assert.equal(
    resolveAccountEmail({ id_token_email: "direct@example.com" }),
    "direct@example.com",
  );
  assert.equal(
    resolveAccountEmail({ id_token: makeJwtWithEmail("jwt@example.com") }),
    "jwt@example.com",
  );
});

test("normalizeQuotaWindows maps all 4 Antigravity windows cleanly", () => {
  const windows = normalizeQuotaWindows(
    {
      groups: [
        {
          displayName: "Gemini",
          buckets: [
            {
              bucketId: "0:gemini-5h",
              window: "5h",
              remainingFraction: 0.47,
              resetTime: "2026-12-01T10:00:00Z",
            },
            {
              bucketId: "1:gemini-weekly",
              window: "weekly",
              remainingFraction: 0.86,
              resetTime: "2026-12-07T10:00:00Z",
            },
          ],
        },
        {
          displayName: "Claude / GPT",
          buckets: [
            {
              bucketId: "2:3p-5h",
              window: "5h",
              remainingFraction: 1,
              resetTime: null,
            },
            {
              bucketId: "3:3p-weekly",
              window: "weekly",
              remainingFraction: 0.9,
              resetTime: "2026-12-07T10:00:00Z",
            },
          ],
        },
      ],
    },
    null,
  );

  assert.equal(windows.length, 4);
  assert.deepEqual(
    windows.map((w) => ({ id: w.id, kind: w.kind, model: w.model, used: w.usedPercent })),
    [
      { id: "0:gemini-5h", kind: "five-hour", model: "Gemini", used: 53 },
      { id: "1:gemini-weekly", kind: "weekly", model: "Gemini", used: 14 },
      { id: "2:3p-5h", kind: "five-hour", model: "Claude/GPT", used: 0 },
      { id: "3:3p-weekly", kind: "weekly", model: "Claude/GPT", used: 10 },
    ],
  );
});

test("readAntigravityUsage fetches email, plan tier, and all quota windows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-provider-limits-"));
  const tokenPath = join(dir, "antigravity-oauth-token");
  try {
    await writeFile(
      tokenPath,
      JSON.stringify({
        token: {
          access_token: "test-access-token",
          expiry: new Date(Date.now() + 3_600_000).toISOString(),
        },
        id_token: makeJwtWithEmail("member1@example.com"),
      }),
      "utf8",
    );

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1internal:loadCodeAssist")) {
        return new Response(
          JSON.stringify({
            cloudaicompanionProject: "projects/demo-proj",
            paidTier: { id: "g1-pro-tier", name: "Google AI Pro" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1internal:retrieveUserQuotaSummary")) {
        return new Response(
          JSON.stringify({
            groups: [
              {
                displayName: "Gemini",
                buckets: [
                  { bucketId: "g-5h", window: "5h", remainingFraction: 0.7 },
                  { bucketId: "g-7d", window: "weekly", remainingFraction: 0.92 },
                ],
              },
              {
                displayName: "Claude/GPT",
                buckets: [
                  { bucketId: "c-5h", window: "5h", remainingFraction: 1.0 },
                  { bucketId: "c-7d", window: "weekly", remainingFraction: 0.95 },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1internal:retrieveUserQuota")) {
        return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const result = await readAntigravityUsage({
      tokenPath,
      fetcher: mockFetch,
      baseUrl: "https://mock.local",
    });

    assert.equal(result.status, "ok");
    if (result.status !== "ok") throw new Error("expected ok");
    assert.equal(result.accountEmail, "member1@example.com");
    assert.equal(result.planLabel, "Google AI Pro");
    assert.equal(result.windows.length, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("selectObservationsForScope aggregates multi-machine distinct accounts and deduplicates shared ones", () => {
  const agDesktop = makeObservation({
    providerId: "Antigravity",
    providerName: "Antigravity",
    resourceKey: "ag:host_desktop",
    hostId: "host_desktop",
    hostName: "Desktop",
    accountKey: "alice@example.com",
    accountEmail: "alice@example.com",
  });
  const agServer = makeObservation({
    providerId: "Antigravity",
    providerName: "Antigravity",
    resourceKey: "ag:host_server",
    hostId: "host_server",
    hostName: "Server",
    accountKey: "bob@example.com",
    accountEmail: "bob@example.com",
  });
  const codexDesktop = makeObservation({
    providerId: "codex",
    providerName: "Codex",
    resourceKey: "codex:host_desktop",
    hostId: "host_desktop",
    hostName: "Desktop",
    accountKey: "shared@example.com",
    accountEmail: "shared@example.com",
  });
  const codexServer = makeObservation({
    providerId: "codex",
    providerName: "Codex",
    resourceKey: "codex:host_server",
    hostId: "host_server",
    hostName: "Server",
    accountKey: "shared@example.com",
    accountEmail: "shared@example.com",
  });

  const allScoped = selectObservationsForScope(
    [agDesktop, agServer, codexServer, codexDesktop],
    "host_desktop",
    true,
  );
  assert.equal(allScoped.length, 3);
  assert.equal(
    allScoped.find((o) => o.providerId === "codex")?.hostId,
    "host_desktop",
  );

  const singleScoped = selectObservationsForScope(
    [agDesktop, agServer, codexDesktop, codexServer],
    "host_server",
    false,
  );
  assert.equal(singleScoped.length, 2);
  assert.deepEqual(
    singleScoped.map((o) => o.accountEmail).sort(),
    ["bob@example.com", "shared@example.com"],
  );
});

test("filterVisibleObservations enforces hideUnavailable, per-provider, per-account, and per-window toggles", () => {
  const agWindows = normalizeExternalWindows("Antigravity", [
    { kind: "five-hour", id: "0:gemini-5h", label: "5h · Gemini", usedPercent: 40, resetsAt: null, model: "Gemini" },
    { kind: "weekly", id: "1:gemini-7d", label: "7d · Gemini", usedPercent: 12, resetsAt: null, model: "Gemini" },
    { kind: "five-hour", id: "2:3p-5h", label: "5h · Claude/GPT", usedPercent: 0, resetsAt: null, model: "Claude/GPT" },
    { kind: "weekly", id: "3:3p-7d", label: "7d · Claude/GPT", usedPercent: 0, resetsAt: null, model: "Claude/GPT" },
  ]);

  const agDesktop = makeObservation({
    providerId: "Antigravity",
    providerName: "Antigravity",
    hostId: "host_1",
    hostName: "Desktop",
    accountKey: "one@example.com",
    accountEmail: "one@example.com",
    windows: agWindows,
  });
  const agServer = makeObservation({
    providerId: "Antigravity",
    providerName: "Antigravity",
    hostId: "host_2",
    hostName: "Server",
    accountKey: "two@example.com",
    accountEmail: "two@example.com",
    windows: agWindows,
  });
  const opencodeUnavailable = makeObservation({
    providerId: "acp-opencode",
    providerName: "OpenCode",
    hostId: "host_1",
    hostName: "Desktop",
    accountKey: null,
    accountEmail: null,
    status: "error",
    errorMessage: "Usage unavailable.",
    windows: [],
  });

  const hiddenWindowKey = buildWindowKey("Antigravity", {
    kind: "five-hour",
    model: "Claude/GPT",
    label: "5h · Claude/GPT",
    usedPercent: 0,
    resetsAt: null,
  });
  const hiddenAccountKey = buildAccountToggleKey(agServer);

  const filtered = filterVisibleObservations(
    [agDesktop, agServer, opencodeUnavailable],
    {
      ...DEFAULT_PREFERENCES,
      hiddenAccounts: [hiddenAccountKey],
      hiddenWindows: [hiddenWindowKey],
    },
  );

  assert.equal(filtered.visibleProviders.length, 1);
  const agProvider = filtered.visibleProviders[0];
  assert.equal(agProvider.accounts.length, 1);
  assert.equal(agProvider.accounts[0].displayAccountLabel, "Desktop · one@example.com");
  assert.equal(agProvider.accounts[0].visibleWindows.length, 3);
  assert.ok(
    !agProvider.accounts[0].visibleWindows.some((w) => w.key === hiddenWindowKey),
  );

  const includingUnavailable = filterVisibleObservations(
    [opencodeUnavailable],
    {
      ...DEFAULT_PREFERENCES,
      hideUnavailable: false,
    },
  );
  assert.equal(includingUnavailable.visibleProviders.length, 1);
  assert.equal(includingUnavailable.visibleProviders[0].providerId, "acp-opencode");
});

test("reconcileAntigravityObservations deduplicates acp-antigravity across two machines while preserving email, plan, and logo", () => {
  const acpBeast = makeObservation({
    resourceKey: 'provider-acp::["host_beast","acp-antigravity"]',
    providerId: "acp-antigravity",
    providerName: "Antigravity",
    logoUrl: "/api/v1/system/providers/acp-antigravity/logo?h=abc",
    iconTint: { light: "#111", dark: "#eee" },
    sourcePluginId: "provider-acp",
    hostId: "host_beast",
    hostName: "Beast",
    accountKey: null,
    accountEmail: null,
    accountLabel: null,
    planLabel: null,
    windows: normalizeExternalWindows("acp-antigravity", [
      { kind: "five-hour", id: "0:5h", label: "5h", usedPercent: 7.58, model: "Gemini" },
    ]),
  });
  const acpServer = makeObservation({
    resourceKey: 'provider-acp::["host_srv","acp-antigravity"]',
    providerId: "acp-antigravity",
    providerName: "Antigravity",
    logoUrl: "/api/v1/system/providers/acp-antigravity/logo?h=abc",
    iconTint: { light: "#111", dark: "#eee" },
    sourcePluginId: "provider-acp",
    hostId: "host_srv",
    hostName: "vmi2771771",
    accountKey: null,
    accountEmail: null,
    accountLabel: null,
    planLabel: null,
    windows: normalizeExternalWindows("acp-antigravity", [
      { kind: "weekly", id: "0:7d", label: "7d", usedPercent: 33.4, model: "Gemini" },
    ]),
  });
  const directBeast = makeObservation({
    resourceKey: "provider-limits::host_beast",
    providerId: "Antigravity",
    providerName: "Antigravity",
    logoUrl: null,
    sourcePluginId: "provider-limits",
    hostId: "host_beast",
    hostName: "Beast",
    accountKey: "ultra@example.com",
    accountEmail: "ultra@example.com",
    accountLabel: null,
    planLabel: "Google AI Ultra",
    windows: normalizeExternalWindows("Antigravity", [
      { kind: "five-hour", id: "gemini-5h", label: "5h", usedPercent: 8, model: "Gemini" },
    ]),
  });
  const directServer = makeObservation({
    resourceKey: "provider-limits::host_srv",
    providerId: "Antigravity",
    providerName: "Antigravity",
    logoUrl: null,
    sourcePluginId: "provider-limits",
    hostId: "host_srv",
    hostName: "vmi2771771",
    accountKey: "pro@example.com",
    accountEmail: "pro@example.com",
    accountLabel: null,
    planLabel: "Google AI Pro · Trial",
    windows: normalizeExternalWindows("Antigravity", [
      { kind: "weekly", id: "gemini-weekly", label: "7d", usedPercent: 33, model: "Gemini" },
    ]),
  });
  const codex = makeObservation({
    providerId: "codex",
    providerName: "Codex",
    hostId: "host_srv",
    hostName: "vmi2771771",
  });

  const reconciled = reconcileAntigravityObservations([
    codex,
    acpBeast,
    acpServer,
    directBeast,
    directServer,
  ]);
  const scoped = selectObservationsForScope(reconciled, "host_beast", true);
  const { visibleProviders } = filterVisibleObservations(scoped, DEFAULT_PREFERENCES);

  assert.equal(visibleProviders.length, 2);
  const ag = visibleProviders.find((p) => p.providerId === "Antigravity");
  assert.ok(ag, "expected a single Antigravity provider group");
  assert.equal(ag.logoUrl, "/api/v1/system/providers/acp-antigravity/logo?h=abc");
  assert.equal(ag.accounts.length, 2);
  assert.deepEqual(
    ag.accounts.map((a) => ({
      label: a.displayAccountLabel,
      plan: a.observation.planLabel,
      source: a.observation.sourcePluginId,
    })),
    [
      { label: "Beast · ultra@example.com", plan: "Google AI Ultra", source: "provider-limits" },
      { label: "vmi2771771 · pro@example.com", plan: "Google AI Pro · Trial", source: "provider-limits" },
    ],
  );
});

test("reconcileAntigravityObservations falls back to acp-antigravity per host when direct collector fails", () => {
  const acpServer = makeObservation({
    resourceKey: 'provider-acp::["host_srv","acp-antigravity"]',
    providerId: "acp-antigravity",
    providerName: "Antigravity",
    logoUrl: "/api/v1/system/providers/acp-antigravity/logo?h=abc",
    sourcePluginId: "provider-acp",
    hostId: "host_srv",
    hostName: "vmi2771771",
    accountKey: null,
    accountEmail: null,
    accountLabel: null,
    planLabel: null,
    windows: normalizeExternalWindows("acp-antigravity", [
      { kind: "weekly", id: "0:7d", label: "7d", usedPercent: 33.4, model: "Gemini" },
    ]),
  });
  const directBeast = makeObservation({
    resourceKey: "provider-limits::host_beast",
    providerId: "Antigravity",
    providerName: "Antigravity",
    sourcePluginId: "provider-limits",
    hostId: "host_beast",
    hostName: "Beast",
    accountKey: "ultra@example.com",
    accountEmail: "ultra@example.com",
    planLabel: "Google AI Ultra",
    windows: normalizeExternalWindows("Antigravity", [
      { kind: "five-hour", id: "gemini-5h", label: "5h", usedPercent: 8, model: "Gemini" },
    ]),
  });
  const directServerFailed = makeObservation({
    resourceKey: "provider-limits::host_srv",
    providerId: "Antigravity",
    providerName: "Antigravity",
    sourcePluginId: "provider-limits",
    hostId: "host_srv",
    hostName: "vmi2771771",
    accountKey: "host:host_srv",
    accountEmail: null,
    planLabel: null,
    status: "error",
    errorMessage: "token missing",
    windows: [],
  });

  const reconciled = reconcileAntigravityObservations([
    acpServer,
    directBeast,
    directServerFailed,
  ]);
  const { visibleProviders } = filterVisibleObservations(reconciled, DEFAULT_PREFERENCES);

  assert.equal(visibleProviders.length, 1);
  const ag = visibleProviders[0];
  assert.equal(ag.providerId, "Antigravity");
  assert.equal(ag.accounts.length, 2);
  const srvAcc = ag.accounts.find((a) => a.observation.hostId === "host_srv");
  assert.ok(srvAcc);
  assert.equal(srvAcc.observation.sourcePluginId, "provider-acp");
  assert.equal(srvAcc.visibleWindows[0]?.key, "Antigravity::weekly:gemini");
});
