import { z } from "zod";

export const normalizedWindowSchema = z.object({
  key: z.string().min(1),
  id: z.string().min(1),
  kind: z.enum(["five-hour", "daily", "weekly", "custom"]),
  label: z.string().min(1),
  compactLabel: z.string().min(1),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
  model: z.string().nullable(),
  cost: z
    .object({
      usedUsdCents: z.number().nonnegative(),
      limitUsdCents: z.number().positive(),
    })
    .nullable(),
});

export type NormalizedWindow = z.infer<typeof normalizedWindowSchema>;

export const usageStatusSchema = z.enum([
  "ok",
  "not_installed",
  "unauthenticated",
  "expired",
  "error",
]);

export type UsageStatus = z.infer<typeof usageStatusSchema>;

export const accountObservationSchema = z.object({
  resourceKey: z.string().min(1),
  providerId: z.string().min(1),
  providerName: z.string().min(1),
  logoUrl: z.string().nullable(),
  icon: z
    .union([z.object({ glyph: z.string() }), z.string()])
    .nullable()
    .default(null),
  iconTint: z
    .object({ light: z.string(), dark: z.string() })
    .nullable()
    .default(null),
  sourcePluginId: z.string().min(1),
  hostId: z.string().nullable(),
  hostName: z.string().nullable(),
  accountKey: z.string().nullable(),
  accountEmail: z.string().nullable(),
  accountLabel: z.string().nullable(),
  planLabel: z.string().nullable(),
  status: usageStatusSchema,
  errorMessage: z.string().nullable(),
  observedAt: z.number().int().nonnegative().nullable(),
  windows: z.array(normalizedWindowSchema),
});

export type AccountObservation = z.infer<typeof accountObservationSchema>;

export const preferencesSchema = z.object({
  showAllMachines: z.boolean().default(true),
  includeMachineName: z.boolean().default(true),
  hideUnavailable: z.boolean().default(true),
  hiddenProviders: z.array(z.string()).default([]),
  hiddenWindows: z.array(z.string()).default([]),
  hiddenAccounts: z.array(z.string()).default([]),
});

export type LimitsPreferences = z.infer<typeof preferencesSchema>;

export const DEFAULT_PREFERENCES: LimitsPreferences = {
  showAllMachines: true,
  includeMachineName: true,
  hideUnavailable: true,
  hiddenProviders: [],
  hiddenWindows: [],
  hiddenAccounts: [],
};

export interface RawExternalWindow {
  kind?: "five-hour" | "daily" | "weekly" | "custom";
  id?: string;
  label: string;
  usedPercent: number;
  resetsAt?: string | null;
  model?: string | null;
  cost?: { usedUsdCents: number; limitUsdCents: number } | null;
}

export function formatWindowLabels(w: RawExternalWindow): {
  label: string;
  compactLabel: string;
} {
  const kind = w.kind ?? "custom";
  const model = w.model?.trim() || null;

  if (kind === "five-hour") {
    return {
      label: model ? `Five-hour limit · ${model}` : "Five-hour limit",
      compactLabel: model ? `5h · ${model}` : "5h",
    };
  }
  if (kind === "weekly") {
    return {
      label: model ? `Weekly · ${model}` : "Weekly limit",
      compactLabel: model ? `7d · ${model}` : "7d",
    };
  }
  if (kind === "daily") {
    return {
      label: model ? `Daily · ${model}` : "Daily limit",
      compactLabel: model ? `1d · ${model}` : "1d",
    };
  }
  return {
    label: w.label,
    compactLabel: w.label,
  };
}

export function buildWindowKey(providerId: string, window: RawExternalWindow): string {
  const rawId = (window.id ?? "").replace(/^\d+:/, "").trim();
  const base =
    window.kind && window.kind !== "custom"
      ? `${window.kind}:${(window.model ?? "").trim().toLowerCase()}`
      : (rawId || window.label).trim().toLowerCase();
  return `${providerId}::${base}`;
}

export function buildAccountToggleKey(obs: Pick<AccountObservation, "providerId" | "accountKey" | "accountEmail" | "hostId" | "resourceKey">): string {
  const identity =
    obs.accountKey ??
    obs.accountEmail ??
    (obs.hostId ? `host:${obs.hostId}` : obs.resourceKey);
  return `${obs.providerId}::${identity}`;
}

export function normalizeExternalWindows(
  providerId: string,
  windows: readonly RawExternalWindow[],
): NormalizedWindow[] {
  return windows.map((w, idx) => {
    const { label, compactLabel } = formatWindowLabels(w);
    return {
      key: buildWindowKey(providerId, w),
      id: w.id ?? `${providerId}-${idx}`,
      kind: w.kind ?? "custom",
      label,
      compactLabel,
      usedPercent: w.usedPercent,
      resetsAt: w.resetsAt ?? null,
      model: w.model ?? null,
      cost: w.cost ?? null,
    };
  });
}

export const ANTIGRAVITY_CANONICAL_PROVIDER_ID = "Antigravity";

export function isAntigravityProviderId(providerId: string): boolean {
  const normalized = providerId.trim().toLowerCase();
  return normalized === "antigravity" || normalized === "acp-antigravity";
}

function normalizeAntigravityObservation(
  obs: AccountObservation,
  fallbackLogoUrl: string | null,
  fallbackIconTint: AccountObservation["iconTint"],
): AccountObservation {
  const logoUrl = obs.logoUrl ?? fallbackLogoUrl;
  const iconTint = obs.iconTint ?? fallbackIconTint;
  if (obs.providerId === ANTIGRAVITY_CANONICAL_PROVIDER_ID) {
    return {
      ...obs,
      logoUrl,
      iconTint,
    };
  }
  return {
    ...obs,
    providerId: ANTIGRAVITY_CANONICAL_PROVIDER_ID,
    providerName: "Antigravity",
    logoUrl,
    iconTint,
    windows: obs.windows.map((w) => ({
      ...w,
      key: buildWindowKey(ANTIGRAVITY_CANONICAL_PROVIDER_ID, w),
    })),
  };
}

/**
 * Reconcile Antigravity observations coming from both the built-in direct
 * collector ("Antigravity") and BB's provider-acp ("acp-antigravity").
 * Prefers the richer direct observation per host (keeps email + plan tier),
 * falls back to provider-acp when direct collection fails, and shares catalog
 * branding so only one Antigravity provider group is ever shown.
 */
export function reconcileAntigravityObservations(
  observations: readonly AccountObservation[],
): AccountObservation[] {
  let sharedLogoUrl: string | null = null;
  let sharedIconTint: AccountObservation["iconTint"] = null;
  const antigravityByHost = new Map<string, AccountObservation[]>();
  const nonAntigravity: AccountObservation[] = [];

  for (const obs of observations) {
    if (!isAntigravityProviderId(obs.providerId)) {
      nonAntigravity.push(obs);
      continue;
    }
    if (!sharedLogoUrl && obs.logoUrl) sharedLogoUrl = obs.logoUrl;
    if (!sharedIconTint && obs.iconTint) sharedIconTint = obs.iconTint;
    const hostKey = obs.hostId ?? obs.resourceKey;
    const bucket = antigravityByHost.get(hostKey);
    if (bucket) bucket.push(obs);
    else antigravityByHost.set(hostKey, [obs]);
  }

  const reconciledAntigravity: AccountObservation[] = [];
  for (const group of antigravityByHost.values()) {
    const direct = group.find(
      (o) =>
        o.providerId === ANTIGRAVITY_CANONICAL_PROVIDER_ID &&
        o.sourcePluginId !== "provider-acp",
    );
    const external = group.find((o) => o !== direct);

    const hostLogoUrl = external?.logoUrl ?? direct?.logoUrl ?? sharedLogoUrl;
    const hostIconTint = external?.iconTint ?? direct?.iconTint ?? sharedIconTint;

    if (
      direct &&
      (direct.status === "ok" || !external || external.status !== "ok")
    ) {
      reconciledAntigravity.push(
        normalizeAntigravityObservation(direct, hostLogoUrl, hostIconTint),
      );
    } else if (external) {
      reconciledAntigravity.push(
        normalizeAntigravityObservation(external, hostLogoUrl, hostIconTint),
      );
    }
  }

  return [...nonAntigravity, ...reconciledAntigravity];
}

/**
 * Select observations for either all connected machines (deduplicating identical
 * accounts per provider) or a single chosen host.
 */
export function selectObservationsForScope(
  observations: readonly AccountObservation[],
  selectedMachineId: string | null,
  showAllMachines: boolean,
): AccountObservation[] {
  const targetMachineId =
    selectedMachineId && selectedMachineId !== "all" ? selectedMachineId : null;

  // When showAllMachines is false, restrict to the selected host (if any).
  const scoped =
    !showAllMachines && targetMachineId
      ? observations.filter(
          (obs) => obs.hostId === null || obs.hostId === targetMachineId,
        )
      : observations;

  // Prioritize the selected machine's observation first so deduplication preserves it.
  const ordered = [...scoped].sort((a, b) => {
    if (targetMachineId) {
      const aSelected = a.hostId === targetMachineId ? 0 : 1;
      const bSelected = b.hostId === targetMachineId ? 0 : 1;
      if (aSelected !== bSelected) return aSelected - bSelected;
    }
    return 0;
  });

  const result: AccountObservation[] = [];
  const seenAccountIndex = new Map<string, number>();

  for (const obs of ordered) {
    const dedupeIdentity = obs.accountKey ?? obs.accountEmail;
    if (!dedupeIdentity) {
      // Keep distinct host errors/unauthenticated rows per host when not yet deduplicable.
      const hostKey = `${obs.providerId}::host:${obs.hostId ?? obs.resourceKey}`;
      if (!seenAccountIndex.has(hostKey)) {
        seenAccountIndex.set(hostKey, result.length);
        result.push(obs);
      }
      continue;
    }

    const key = `${obs.providerId}::${dedupeIdentity}`;
    const existingIdx = seenAccountIndex.get(key);
    if (existingIdx === undefined) {
      seenAccountIndex.set(key, result.length);
      result.push(obs);
    } else if (result[existingIdx].status !== "ok" && obs.status === "ok") {
      result[existingIdx] = obs;
    }
  }

  return result;
}

export function formatAccountDisplayLabel(
  obs: AccountObservation,
  prefs: LimitsPreferences,
  totalAccountsForProvider: number,
): string {
  const baseEmail = obs.accountEmail ?? obs.accountLabel ?? obs.providerName;
  if (
    prefs.includeMachineName &&
    obs.hostName &&
    (prefs.showAllMachines || totalAccountsForProvider > 1)
  ) {
    if (obs.accountEmail) {
      return `${obs.hostName} · ${obs.accountEmail}`;
    }
    if (obs.accountLabel && obs.accountLabel !== obs.hostName) {
      return `${obs.hostName} · ${obs.accountLabel}`;
    }
    return obs.hostName;
  }
  return baseEmail;
}

export function filterVisibleObservations(
  observations: readonly AccountObservation[],
  prefs: LimitsPreferences,
): {
  visibleProviders: Array<{
    providerId: string;
    providerName: string;
    logoUrl: string | null;
    icon: AccountObservation["icon"];
    iconTint: AccountObservation["iconTint"];
    accounts: Array<{
      observation: AccountObservation;
      displayAccountLabel: string;
      visibleWindows: NormalizedWindow[];
    }>;
  }>;
} {
  const hiddenProviders = new Set(prefs.hiddenProviders);
  const hiddenWindows = new Set(prefs.hiddenWindows);
  const hiddenAccounts = new Set(prefs.hiddenAccounts);

  const byProvider = new Map<string, AccountObservation[]>();
  for (const obs of observations) {
    if (hiddenProviders.has(obs.providerId)) continue;
    if (prefs.hideUnavailable && obs.status !== "ok") continue;
    if (hiddenAccounts.has(buildAccountToggleKey(obs))) continue;

    const list = byProvider.get(obs.providerId);
    if (list) list.push(obs);
    else byProvider.set(obs.providerId, [obs]);
  }

  const visibleProviders = [...byProvider.entries()].map(([, list]) => {
    const first = list[0];
    return {
      providerId: first.providerId,
      providerName: first.providerName,
      logoUrl: first.logoUrl,
      icon: first.icon,
      iconTint: first.iconTint,
      accounts: list.map((obs) => ({
        observation: obs,
        displayAccountLabel: formatAccountDisplayLabel(obs, prefs, list.length),
        visibleWindows: obs.windows.filter((w) => !hiddenWindows.has(w.key)),
      })),
    };
  });

  return { visibleProviders };
}
