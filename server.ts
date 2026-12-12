import {
  defineRpcContract,
  PLUGIN_CLI_OUTPUT_MAX_BYTES,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { usageHostContract, type HostUsageState } from "./contract.js";
import {
  accountObservationSchema,
  ANTIGRAVITY_CANONICAL_PROVIDER_ID,
  DEFAULT_PREFERENCES,
  filterVisibleObservations,
  isAntigravityProviderId,
  normalizedWindowSchema,
  normalizeExternalWindows,
  preferencesSchema,
  reconcileAntigravityObservations,
  selectObservationsForScope,
  type AccountObservation,
  type LimitsPreferences,
} from "./limits-model.js";

const ANTIGRAVITY_PROVIDER_ID = ANTIGRAVITY_CANONICAL_PROVIDER_ID;
const LIST_RESOURCES = "provider-usage.v1.listResources";
const GET_RESOURCE = "provider-usage.v1.getResource";
const PREFS_KV_KEY = "preferences";
const LIMITS_CHANGED = "limits-changed";
const CACHE_TTL_MS = 60_000;
const HOST_CALL_TIMEOUT_MS = 20_000;
const EXTERNAL_RPC_TIMEOUT_MS = 20_000;

const externalListResourcesOutputSchema = z.object({
  label: z.string().optional(),
  resources: z.array(
    z.object({
      id: z.string().min(1),
      accountKey: z.string().nullable().optional(),
      providerId: z.string().min(1),
      label: z.string().min(1),
      scope: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("shared") }).passthrough(),
        z
          .object({
            kind: z.literal("host"),
            hostId: z.string().min(1),
            hostName: z.string().min(1),
          })
          .passthrough(),
      ]),
    }).passthrough(),
  ),
}).passthrough();

const externalWindowSchema = z.object({
  kind: z.enum(["five-hour", "daily", "weekly", "custom"]).optional(),
  id: z.string().optional(),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  cost: z
    .object({
      usedUsdCents: z.number().nonnegative(),
      limitUsdCents: z.number().positive(),
    })
    .nullable()
    .optional(),
}).passthrough();

const externalGetResourceOutputSchema = z.object({
  accountKey: z.string().nullable().optional(),
  observedAt: z.number().nullable().optional(),
  usage: z.discriminatedUnion("status", [
    z
      .object({
        status: z.literal("ok"),
        accountEmail: z.string().nullable().optional(),
        planLabel: z.string().nullable().optional(),
        windows: z.array(externalWindowSchema),
      })
      .passthrough(),
    z.object({ status: z.literal("not_installed") }).passthrough(),
    z.object({ status: z.literal("unauthenticated") }).passthrough(),
    z.object({ status: z.literal("expired") }).passthrough(),
    z
      .object({
        status: z.literal("error"),
        message: z.string().optional(),
      })
      .passthrough(),
  ]),
}).passthrough();

const antigravityUsageContract = defineRpcContract({
  [LIST_RESOURCES]: {
    input: z.object({}),
    output: z.object({
      label: z.string().min(1).optional(),
      resources: z.array(
        z.object({
          accountKey: z.string().min(1).nullable(),
          id: z.string().min(1),
          providerId: z.string().min(1),
          label: z.string().min(1),
          scope: z.object({
            kind: z.literal("host"),
            hostId: z.string().min(1),
            hostName: z.string().min(1),
          }),
        }),
      ),
    }),
  },
  [GET_RESOURCE]: {
    input: z.object({ resourceId: z.string().min(1), refresh: z.boolean() }),
    output: z.object({
      accountKey: z.string().min(1).nullable(),
      observedAt: z.number().int().nonnegative().nullable(),
      usage: z.discriminatedUnion("status", [
        z.object({
          status: z.literal("ok"),
          plan: z.null(),
          accountEmail: z.string().nullable(),
          planLabel: z.string().nullable(),
          windows: z.array(
            z.object({
              kind: z.enum(["five-hour", "daily", "weekly", "custom"]),
              id: z.string().min(1),
              label: z.string().min(1),
              usedPercent: z.number().nonnegative(),
              resetsAt: z.string().nullable(),
              model: z.string().nullable(),
              cost: z.null(),
            }),
          ),
        }),
        ...(["not_installed", "unauthenticated", "expired"] as const).map(
          (status) =>
            z.object({
              status: z.literal(status),
              plan: z.null(),
              accountEmail: z.null(),
              planLabel: z.null(),
            }),
        ),
        z.object({
          status: z.literal("error"),
          plan: z.null(),
          accountEmail: z.null(),
          planLabel: z.null(),
          message: z.string(),
        }),
      ]),
    }),
  },
});

const machineSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
});

const visibleAccountSchema = z.object({
  observation: accountObservationSchema,
  displayAccountLabel: z.string(),
  visibleWindows: z.array(normalizedWindowSchema),
});

const visibleProviderSchema = z.object({
  providerId: z.string(),
  providerName: z.string(),
  logoUrl: z.string().nullable(),
  icon: z.union([z.object({ glyph: z.string() }), z.string()]).nullable(),
  iconTint: z.object({ light: z.string(), dark: z.string() }).nullable(),
  accounts: z.array(visibleAccountSchema),
});

export const rpcContract = defineRpcContract({
  limits_snapshot: {
    input: z.object({
      machineId: z.string().nullable().default(null),
      force: z.boolean().default(false),
    }),
    output: z.object({
      machines: z.array(machineSummarySchema),
      preferences: preferencesSchema,
      allObservations: z.array(accountObservationSchema),
      visibleProviders: z.array(visibleProviderSchema),
    }),
  },
  limits_updatePreferences: {
    input: z.object({
      showAllMachines: z.boolean().optional(),
      includeMachineName: z.boolean().optional(),
      hideUnavailable: z.boolean().optional(),
      hiddenProviders: z.array(z.string()).optional(),
      hiddenWindows: z.array(z.string()).optional(),
      hiddenAccounts: z.array(z.string()).optional(),
    }),
    output: preferencesSchema,
  },
});

interface CachedAntigravity {
  state: HostUsageState;
  observedAt: number;
}

interface CachedExternal {
  observation: AccountObservation;
  loadedAt: number;
}

function truncateOutput(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= PLUGIN_CLI_OUTPUT_MAX_BYTES) {
    return text;
  }
  const suffix = "\n... (output truncated)";
  const maxBytes =
    PLUGIN_CLI_OUTPUT_MAX_BYTES - Buffer.byteLength(suffix, "utf8");
  let out = text;
  while (Buffer.byteLength(out, "utf8") > maxBytes && out.length > 0) {
    out = out.slice(0, Math.floor(out.length * 0.9));
  }
  return `${out}${suffix}`;
}

async function runBatched<T, R>(
  items: readonly T[],
  batchSize: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = await Promise.all(items.slice(i, i + batchSize).map(fn));
    results.push(...batch);
  }
  return results;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    showAllMachines: {
      type: "boolean",
      label: "Show accounts from all connected machines",
      default: true,
    },
    hideUnavailable: {
      type: "boolean",
      label: "Hide unavailable or unsubscribed providers",
      default: true,
    },
    includeMachineName: {
      type: "boolean",
      label: "Include machine name in account label",
      default: true,
    },
  });

  const usageHost = bb.hosts.experimental_client({ contract: usageHostContract });
  const antigravityCache = new Map<string, CachedAntigravity>();
  const antigravityInflight = new Map<string, Promise<CachedAntigravity>>();
  const externalCache = new Map<string, CachedExternal>();
  const externalInflight = new Map<string, Promise<AccountObservation | null>>();

  async function readPreferences(): Promise<LimitsPreferences> {
    const [stored, scalar] = await Promise.all([
      bb.storage.kv.get<unknown>(PREFS_KV_KEY),
      settings.get(),
    ]);
    const parsed = preferencesSchema.safeParse(stored);
    if (parsed.success) {
      return parsed.data;
    }
    return {
      ...DEFAULT_PREFERENCES,
      showAllMachines: scalar.showAllMachines,
      hideUnavailable: scalar.hideUnavailable,
      includeMachineName: scalar.includeMachineName,
    };
  }

  async function writePreferences(
    patch: Partial<LimitsPreferences>,
  ): Promise<LimitsPreferences> {
    const current = await readPreferences();
    const next = preferencesSchema.parse({ ...current, ...patch });
    await bb.storage.kv.set(PREFS_KV_KEY, next);
    await settings.experimental_set({
      showAllMachines: next.showAllMachines,
      hideUnavailable: next.hideUnavailable,
      includeMachineName: next.includeMachineName,
    });
    bb.realtime.publish(LIMITS_CHANGED, { updatedAt: Date.now() });
    return next;
  }

  // Keep KV preferences synced if user changes scalar settings via CLI or settings API.
  let syncingFromWrite = false;
  settings.onChange((next) => {
    if (syncingFromWrite) return;
    void (async () => {
      const current = await readPreferences();
      const merged = preferencesSchema.parse({
        ...current,
        showAllMachines: next.showAllMachines,
        hideUnavailable: next.hideUnavailable,
        includeMachineName: next.includeMachineName,
      });
      await bb.storage.kv.set(PREFS_KV_KEY, merged);
      bb.realtime.publish(LIMITS_CHANGED, { updatedAt: Date.now() });
    })();
  });

  const markCacheStale = () => {
    for (const [k, v] of antigravityCache.entries()) {
      antigravityCache.set(k, { ...v, observedAt: 0 });
    }
    for (const [k, v] of externalCache.entries()) {
      externalCache.set(k, { ...v, loadedAt: 0 });
    }
  };
  bb.events.on("thread.idle", markCacheStale);
  bb.events.on("thread.failed", markCacheStale);

  async function readAntigravityForHost(
    hostId: string,
    refresh: boolean,
  ): Promise<CachedAntigravity> {
    const existing = antigravityCache.get(hostId);
    if (
      !refresh &&
      existing &&
      existing.state.status === "ok" &&
      Date.now() - existing.observedAt < CACHE_TTL_MS
    ) {
      return existing;
    }

    const active = antigravityInflight.get(hostId);
    if (active) return active;

    const promise = (async (): Promise<CachedAntigravity> => {
      try {
        const state = await usageHost.call(
          "usage.readAntigravity",
          {},
          { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS },
        );
        const obs: CachedAntigravity = { state, observedAt: Date.now() };
        if (state.status !== "error" || existing?.state.status !== "ok") {
          antigravityCache.set(hostId, obs);
        }
        return obs;
      } catch (cause) {
        const fallback: CachedAntigravity = {
          state: {
            status: "error",
            accountEmail: null,
            planLabel: null,
            message:
              cause instanceof Error
                ? cause.message
                : "Could not read Antigravity usage from machine.",
          },
          observedAt: Date.now(),
        };
        return existing?.state.status === "ok" && !refresh ? existing : fallback;
      }
    })().finally(() => {
      if (antigravityInflight.get(hostId) === promise) {
        antigravityInflight.delete(hostId);
      }
    });

    antigravityInflight.set(hostId, promise);
    return promise;
  }

  async function collectAllObservations(force: boolean): Promise<{
    machines: Array<{ id: string; name: string; status: string }>;
    observations: AccountObservation[];
  }> {
    const [allHosts, allProviders, discoveredSources] = await Promise.all([
      bb.sdk.hosts.list().then((list) => list.filter((h) => h.type !== "ephemeral")),
      bb.sdk.providers.list().catch(() => []),
      bb.sdk.plugins
        .experimental_discoverRpc({ method: LIST_RESOURCES })
        .catch(() => []),
    ]);

    const connectedHosts = allHosts.filter((h) => h.status === "connected");
    const connectedHostIds = new Set(connectedHosts.map((h) => h.id));
    const providerCatalog = new Map(allProviders.map((p) => [p.id, p]));
    const externalSources = discoveredSources.filter(
      (s) => s.pluginId !== bb.pluginId,
    );

    const observations: AccountObservation[] = [];
    const acpAntigravityCatalog = providerCatalog.get("acp-antigravity");

    // 1. Built-in Antigravity quota collection on each connected host (direct Cloud Code API).
    // Run in parallel with listing external sources so we can skip redundant
    // provider-acp acp-antigravity fetches on hosts where direct collection succeeds.
    const resourceTasks: Array<{
      pluginId: string;
      resource: z.infer<typeof externalListResourcesOutputSchema>["resources"][number];
    }> = [];

    const [antigravityResults] = await Promise.all([
      runBatched(
        connectedHosts,
        4,
        async (host): Promise<AccountObservation> => {
          const obs = await readAntigravityForHost(host.id, force);
          const state = obs.state;
          const rawEmail = state.status === "ok" ? state.accountEmail : null;
          return {
            resourceKey: `${bb.pluginId}::${host.id}`,
            providerId: ANTIGRAVITY_PROVIDER_ID,
            providerName: "Antigravity",
            logoUrl: acpAntigravityCatalog?.logoUrl ?? null,
            icon: null,
            iconTint: acpAntigravityCatalog?.strings?.iconTint ?? null,
            sourcePluginId: bb.pluginId,
            hostId: host.id,
            hostName: host.name,
            accountKey: rawEmail ?? `host:${host.id}`,
            accountEmail: rawEmail,
            accountLabel: null,
            planLabel: state.status === "ok" ? state.planLabel : null,
            status: state.status,
            errorMessage: state.status === "error" ? state.message : null,
            observedAt: obs.observedAt,
            windows:
              state.status === "ok"
                ? normalizeExternalWindows(ANTIGRAVITY_PROVIDER_ID, state.windows)
                : [],
          };
        },
      ),
      runBatched(externalSources, 4, async (source) => {
        try {
          const listed = await bb.sdk.plugins.callRpc({
            pluginId: source.pluginId,
            method: LIST_RESOURCES,
            input: {},
            outputSchema: externalListResourcesOutputSchema,
            signal: AbortSignal.timeout(EXTERNAL_RPC_TIMEOUT_MS),
          });
          for (const res of listed.resources) {
            if (
              res.scope.kind === "host" &&
              !connectedHostIds.has(res.scope.hostId)
            ) {
              continue;
            }
            resourceTasks.push({ pluginId: source.pluginId, resource: res });
          }
        } catch (cause) {
          bb.log.debug(
            `Could not list usage resources from ${source.pluginId}: ${String(cause)}`,
          );
        }
      }),
    ]);

    const okDirectAntigravityHosts = new Set(
      antigravityResults
        .filter((o) => o.status === "ok" && o.hostId !== null)
        .map((o) => o.hostId as string),
    );

    const filteredResourceTasks = resourceTasks.filter(({ resource }) => {
      if (
        isAntigravityProviderId(resource.providerId) &&
        resource.scope.kind === "host" &&
        okDirectAntigravityHosts.has(resource.scope.hostId)
      ) {
        return false;
      }
      return true;
    });

    // 2. Collect external provider-usage.v1 sources across all connected machines.
    const externalResults = await runBatched(
      filteredResourceTasks,
      4,
      async ({ pluginId, resource }) => {
        const cacheKey = `${pluginId}::${resource.id}`;
        const cached = externalCache.get(cacheKey);
        if (
          !force &&
          cached &&
          cached.observation.status === "ok" &&
          Date.now() - cached.loadedAt < CACHE_TTL_MS
        ) {
          return cached.observation;
        }

        const inflightPromise = externalInflight.get(cacheKey);
        if (inflightPromise) return inflightPromise;

        const p = (async (): Promise<AccountObservation | null> => {
          const catalogEntry = providerCatalog.get(resource.providerId);
          const providerName =
            catalogEntry?.displayName ?? resource.label ?? resource.providerId;
          const hostId =
            resource.scope.kind === "host" ? resource.scope.hostId : null;
          const hostName =
            resource.scope.kind === "host" ? resource.scope.hostName : null;

          try {
            const fetched = await bb.sdk.plugins.callRpc({
              pluginId,
              method: GET_RESOURCE,
              input: { resourceId: resource.id, refresh: force },
              outputSchema: externalGetResourceOutputSchema,
              signal: AbortSignal.timeout(EXTERNAL_RPC_TIMEOUT_MS),
            });

            const usage = fetched.usage;
            const obs: AccountObservation = {
              resourceKey: cacheKey,
              providerId: resource.providerId,
              providerName,
              logoUrl: catalogEntry?.logoUrl ?? null,
              icon: null,
              iconTint: catalogEntry?.strings?.iconTint ?? null,
              sourcePluginId: pluginId,
              hostId,
              hostName,
              accountKey: fetched.accountKey ?? resource.accountKey ?? null,
              accountEmail:
                usage.status === "ok" ? (usage.accountEmail ?? null) : null,
              accountLabel:
                resource.scope.kind === "shared"
                  ? (usage.status === "ok"
                      ? (usage.accountEmail ?? resource.label)
                      : resource.label)
                  : null,
              planLabel:
                usage.status === "ok" ? (usage.planLabel ?? null) : null,
              status: usage.status,
              errorMessage:
                usage.status === "error"
                  ? (usage.message ?? "Usage unavailable.")
                  : null,
              observedAt: fetched.observedAt ?? Date.now(),
              windows:
                usage.status === "ok"
                  ? normalizeExternalWindows(resource.providerId, usage.windows)
                  : [],
            };

            if (obs.status !== "error" || !cached) {
              externalCache.set(cacheKey, {
                observation: obs,
                loadedAt: Date.now(),
              });
            }
            return obs;
          } catch {
            if (cached) return cached.observation;
            return {
              resourceKey: cacheKey,
              providerId: resource.providerId,
              providerName,
              logoUrl: catalogEntry?.logoUrl ?? null,
              icon: null,
              iconTint: catalogEntry?.strings?.iconTint ?? null,
              sourcePluginId: pluginId,
              hostId,
              hostName,
              accountKey: resource.accountKey ?? null,
              accountEmail: null,
              accountLabel:
                resource.scope.kind === "shared" ? resource.label : null,
              planLabel: null,
              status: "error",
              errorMessage: "Usage could not be collected.",
              observedAt: null,
              windows: [],
            };
          }
        })().finally(() => {
          if (externalInflight.get(cacheKey) === p) {
            externalInflight.delete(cacheKey);
          }
        });

        externalInflight.set(cacheKey, p);
        return p;
      },
    );

    for (const obs of externalResults) {
      if (obs) observations.push(obs);
    }

    observations.push(...antigravityResults);

    const reconciledObservations = reconcileAntigravityObservations(observations);

    // Sort providers consistently by BB's catalog order, keeping Antigravity cleanly grouped.
    const catalogOrder = new Map(allProviders.map((p, idx) => [p.id, idx]));
    const getCatalogIndex = (providerId: string): number =>
      catalogOrder.get(providerId) ??
      (providerId === ANTIGRAVITY_PROVIDER_ID
        ? catalogOrder.get("acp-antigravity")
        : undefined) ??
      Number.MAX_SAFE_INTEGER;
    reconciledObservations.sort((a, b) => {
      const idxA = getCatalogIndex(a.providerId);
      const idxB = getCatalogIndex(b.providerId);
      if (idxA !== idxB) return idxA - idxB;
      return a.providerName.localeCompare(b.providerName);
    });

    return {
      machines: connectedHosts.map((h) => ({
        id: h.id,
        name: h.name,
        status: h.status,
      })),
      observations: reconciledObservations,
    };
  }

  // Register Antigravity on BB's standard provider-usage.v1 discovery contract too,
  // so `bb settings usage` and other consumers see full Antigravity quotas if enabled.
  bb.rpc.register(
    antigravityUsageContract,
    {
      async [LIST_RESOURCES]() {
        const hosts = (await bb.sdk.hosts.list()).filter(
          (host) => host.status === "connected",
        );
        return {
          resources: hosts.map((host) => {
            const cached = antigravityCache.get(host.id);
            const email =
              cached?.state.status === "ok" ? cached.state.accountEmail : null;
            return {
              accountKey: email ?? `host:${host.id}`,
              id: host.id,
              providerId: ANTIGRAVITY_PROVIDER_ID,
              label: ANTIGRAVITY_PROVIDER_ID,
              scope: {
                kind: "host" as const,
                hostId: host.id,
                hostName: host.name,
              },
            };
          }),
        };
      },
      async [GET_RESOURCE]({ resourceId, refresh }) {
        const obs = await readAntigravityForHost(resourceId, refresh);
        const state = obs.state;
        const base = {
          accountKey:
            state.status === "ok"
              ? (state.accountEmail ?? `host:${resourceId}`)
              : `host:${resourceId}`,
          observedAt: obs.observedAt,
        };
        if (state.status === "ok") {
          return {
            ...base,
            usage: {
              status: "ok" as const,
              plan: null,
              accountEmail: state.accountEmail,
              planLabel: state.planLabel,
              windows: state.windows.map((w) => ({
                kind: "custom" as const,
                id: w.id,
                label:
                  w.kind === "five-hour" && w.model
                    ? `5h · ${w.model}`
                    : w.kind === "weekly" && w.model
                      ? `7d · ${w.model}`
                      : w.label,
                usedPercent: w.usedPercent,
                resetsAt: w.resetsAt,
                model: w.model,
                cost: null,
              })),
            },
          };
        }
        if (state.status === "error") {
          return {
            ...base,
            usage: {
              status: "error" as const,
              plan: null,
              accountEmail: null,
              planLabel: null,
              message: state.message,
            },
          };
        }
        return {
          ...base,
          usage: {
            status: state.status,
            plan: null,
            accountEmail: null,
            planLabel: null,
          },
        };
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Supplies 5-hour and weekly Antigravity quotas per connected host.",
    },
  );

  // Register app RPC for the sidebar footer card and dynamic settings UI.
  bb.rpc.register(rpcContract, {
    async limits_snapshot({ machineId, force }) {
      const [prefs, { machines, observations }] = await Promise.all([
        readPreferences(),
        collectAllObservations(force),
      ]);
      const effectiveMachineId = machineId ?? machines[0]?.id ?? null;
      const effectiveShowAll = machineId ? false : prefs.showAllMachines;
      const scoped = selectObservationsForScope(
        observations,
        effectiveMachineId,
        effectiveShowAll,
      );
      const { visibleProviders } = filterVisibleObservations(scoped, prefs);
      return {
        machines,
        preferences: prefs,
        allObservations: observations,
        visibleProviders,
      };
    },
    async limits_updatePreferences(patch) {
      syncingFromWrite = true;
      try {
        return await writePreferences(patch);
      } finally {
        syncingFromWrite = false;
      }
    },
  });

  const cliHelp = [
    "Usage:",
    "  bb provider-limits [--machine <id-or-name>] [--all] [--refresh] [--json]",
  ].join("\n");

  bb.cli.register({
    name: "provider-limits",
    summary:
      "Inspect subscription and quota limits across all providers and connected BB machines",
    commands: [
      {
        name: "show",
        summary: "Show provider limits across connected machines",
        usage:
          "bb provider-limits [--machine <id-or-name>] [--all] [--refresh] [--json]",
      },
    ],
    async run(argv) {
      if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
        return { exitCode: 0, stdout: cliHelp };
      }

      const json = argv.includes("--json");
      const refresh = argv.includes("--refresh");
      const includeAll = argv.includes("--all");
      let machineFilter: string | null = null;
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--machine" || argv[i] === "--host") {
          machineFilter = argv[i + 1] ?? null;
        }
      }

      const [prefs, { machines, observations }] = await Promise.all([
        readPreferences(),
        collectAllObservations(refresh),
      ]);

      let targetMachineId: string | null = null;
      if (machineFilter) {
        const matched = machines.find(
          (m) =>
            m.id === machineFilter ||
            m.name.toLowerCase() === machineFilter.toLowerCase(),
        );
        if (!matched) {
          return {
            exitCode: 1,
            stderr: `No connected machine matched "${machineFilter}".`,
          };
        }
        targetMachineId = matched.id;
      }

      const effectivePrefs = includeAll
        ? {
            ...prefs,
            hideUnavailable: false,
            hiddenProviders: [],
            hiddenWindows: [],
            hiddenAccounts: [],
          }
        : prefs;

      const scoped = selectObservationsForScope(
        observations,
        targetMachineId,
        targetMachineId ? false : effectivePrefs.showAllMachines,
      );
      const { visibleProviders } = filterVisibleObservations(
        scoped,
        effectivePrefs,
      );

      if (json) {
        return {
          exitCode: 0,
          stdout: truncateOutput(
            JSON.stringify({ machines, providers: visibleProviders }, null, 2),
          ),
        };
      }

      if (visibleProviders.length === 0) {
        return { exitCode: 0, stdout: "No visible provider limits." };
      }

      const lines: string[] = [];
      for (const provider of visibleProviders) {
        lines.push(provider.providerName);
        for (const acc of provider.accounts) {
          const plan = acc.observation.planLabel
            ? ` [${acc.observation.planLabel}]`
            : "";
          lines.push(`  ${acc.displayAccountLabel}${plan}`);
          if (acc.observation.status === "ok") {
            for (const w of acc.visibleWindows) {
              const resetPart = w.resetsAt ? ` (resets ${w.resetsAt})` : "";
              lines.push(`    - ${w.compactLabel}: ${w.usedPercent}%${resetPart}`);
            }
          } else {
            lines.push(
              `    ! ${acc.observation.errorMessage ?? acc.observation.status}`,
            );
          }
        }
      }

      return { exitCode: 0, stdout: truncateOutput(lines.join("\n")) };
    },
  });
}
