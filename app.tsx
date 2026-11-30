import {
  definePluginApp,
  experimental_Icon,
  experimental_ProviderIcon,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import * as React from "react";
import { Button } from "./components/ui/button.js";
import { Checkbox } from "./components/ui/checkbox.js";
import { cn } from "./lib/utils.js";
import {
  buildAccountToggleKey,
  type AccountObservation,
  type LimitsPreferences,
  type NormalizedWindow,
} from "./limits-model.js";
import type { rpcContract } from "./server.js";

const ProviderIcon = experimental_ProviderIcon;
const BbIcon = experimental_Icon;

const ALL_TAB_ID = "__all__";
const AUTO_REFRESH_MS = 180_000;
const MACHINE_STORAGE_KEY = "bb.provider-limits.selected-machine.v1";

interface SnapshotData {
  machines: Array<{ id: string; name: string; status: string }>;
  preferences: LimitsPreferences;
  allObservations: AccountObservation[];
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
}

function ProviderLimitsFooterIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("size-3.5", className)}
    >
      <path d="M12 14l3.5-3.5" />
      <path d="M4.2 15.5a8.5 8.5 0 1 1 15.6 0" />
      <path d="M6.5 19h11" />
    </svg>
  );
}

function AntigravityMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M14.1452 14.6818C14.9937 15.3182 16.2664 14.894 15.0997 13.7273C11.5998 10.3333 12.3421 1 7.99366 1C3.64518 1 4.3876 10.3333 0.887603 13.7273C-0.385123 15 0.993664 15.3182 1.84215 14.6818C5.13002 12.4545 4.9179 8.5303 7.99366 8.5303C11.0694 8.5303 10.8573 12.4545 14.1452 14.6818Z"
        fill="currentColor"
      />
    </svg>
  );
}

function formatCompactCountdown(resetsAt: string | null): string | null {
  if (!resetsAt) return null;
  const resetDate = new Date(resetsAt);
  if (Number.isNaN(resetDate.getTime())) return null;

  const diffMs = resetDate.getTime() - Date.now();
  if (diffMs <= 0) return "now";

  const totalMinutes = Math.round(diffMs / 60_000);
  if (totalMinutes < 60) return `${Math.max(1, totalMinutes)}m`;

  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes === 0 ? `${totalHours}h` : `${totalHours}h ${remMinutes}m`;
  }

  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours === 0 ? `${days}d` : `${days}d ${remHours}h`;
}

function formatResetTooltip(resetsAt: string | null): string | undefined {
  if (!resetsAt) return undefined;
  const resetDate = new Date(resetsAt);
  if (Number.isNaN(resetDate.getTime())) return undefined;
  return `Resets ${resetDate.toLocaleString()}`;
}

function progressToneClass(usedPercent: number): string {
  if (usedPercent >= 95) return "bg-destructive";
  if (usedPercent >= 80) return "bg-warning";
  return "bg-foreground";
}

function toneForAccounts(
  accounts: readonly { visibleWindows: readonly NormalizedWindow[] }[],
): "critical" | "warning" | null {
  let hasWarning = false;
  for (const acc of accounts) {
    for (const w of acc.visibleWindows) {
      if (w.usedPercent >= 95) return "critical";
      if (w.usedPercent >= 80) hasWarning = true;
    }
  }
  return hasWarning ? "warning" : null;
}

function formatUnavailableReason(obs: AccountObservation): string {
  if (obs.status === "not_installed") return "CLI not installed.";
  if (obs.status === "unauthenticated") return "Sign in required.";
  if (obs.status === "expired") return "Session expired.";
  return obs.errorMessage?.trim() || "Usage unavailable.";
}

function ProviderGlyph({
  provider,
  tinted = true,
  className = "size-3.5",
}: {
  provider: {
    providerId: string;
    logoUrl: string | null;
    icon: AccountObservation["icon"];
    iconTint: AccountObservation["iconTint"];
  };
  tinted?: boolean;
  className?: string;
}) {
  return (
    <ProviderIcon
      providerKind="agent"
      provider={{
        id: provider.providerId,
        logoUrl: provider.logoUrl,
        icon: provider.icon,
        strings: tinted ? { iconTint: provider.iconTint } : { iconTint: null },
      }}
      fallback="Bot"
      className={className}
    />
  );
}

function readStoredMachineId(): string | null {
  try {
    return window.localStorage.getItem(MACHINE_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredMachineId(machineId: string | null): void {
  try {
    if (machineId) {
      window.localStorage.setItem(MACHINE_STORAGE_KEY, machineId);
    } else {
      window.localStorage.removeItem(MACHINE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

function MachinePicker({
  machines,
  activeMachineId,
  showAllMachines,
  onSelect,
}: {
  machines: SnapshotData["machines"];
  activeMachineId: string | null;
  showAllMachines: boolean;
  onSelect: (machineId: string | null) => void;
}) {
  const [open, setOpen] = React.useState(false);
  const containerRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (machines.length === 0) return null;

  const selectedMachine =
    activeMachineId !== null
      ? machines.find((m) => m.id === activeMachineId) ?? machines[0]
      : null;
  const isAllMode = showAllMachines && activeMachineId === null;
  const buttonLabel = isAllMode ? "All" : (selectedMachine?.name ?? machines[0]?.name ?? "Host");

  return (
    <div ref={containerRef} className="relative flex min-w-0 max-w-full">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          isAllMode
            ? "Showing all connected machines"
            : `Showing machine: ${selectedMachine?.name ?? machines[0]?.name ?? ""}`
        }
        onClick={() => setOpen((prev) => !prev)}
        className="flex h-6 min-w-0 max-w-full items-center overflow-hidden rounded-md px-1.5 text-[10px] leading-[14px] font-medium text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
      >
        <span className="block min-w-0 flex-1 truncate">{buttonLabel}</span>
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 top-7 z-50 min-w-40 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
        >
          <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
            Machine filter
          </div>
          {showAllMachines && (
            <>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={isAllMode}
                onClick={() => {
                  onSelect(null);
                  setOpen(false);
                }}
                className="flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-state-hover hover:text-foreground"
              >
                <span className="truncate font-medium">All machines</span>
                {isAllMode && (
                  <BbIcon
                    name="Check"
                    aria-hidden="true"
                    className="size-3.5 shrink-0"
                  />
                )}
              </button>
              <div className="my-1 h-px bg-border" />
            </>
          )}
          {machines.map((machine) => {
            const selected = isAllMode
              ? false
              : machine.id === (selectedMachine?.id ?? machines[0]?.id);
            return (
              <button
                key={machine.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => {
                  onSelect(machine.id);
                  setOpen(false);
                }}
                className="flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-state-hover hover:text-foreground"
              >
                <span className="truncate">{machine.name}</span>
                {selected && (
                  <BbIcon
                    name="Check"
                    aria-hidden="true"
                    className="size-3.5 shrink-0"
                  />
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SidebarLimitsCard({ dismiss }: { dismiss(): void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [machineId, setMachineId] = React.useState<string | null>(() =>
    readStoredMachineId(),
  );
  const [selectedTab, setSelectedTab] = React.useState<string>(ALL_TAB_ID);
  const [snapshot, setSnapshot] = React.useState<SnapshotData | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [errorText, setErrorText] = React.useState<string | null>(null);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadSnapshot = React.useCallback(
    async (opts: { force?: boolean; targetMachineId?: string | null } = {}) => {
      const effectiveMachineId =
        opts.targetMachineId !== undefined ? opts.targetMachineId : machineId;
      if (opts.force) {
        setRefreshing(true);
      } else if (!snapshot) {
        setLoading(true);
      }
      try {
        const next = await rpc.call("limits_snapshot", {
          machineId: effectiveMachineId,
          force: opts.force ?? false,
        });
        if (!mountedRef.current) return;
        setSnapshot(next);
        setErrorText(null);
        if (
          !effectiveMachineId &&
          next.machines.length > 0 &&
          !next.preferences.showAllMachines
        ) {
          const fallbackId = next.machines[0]?.id ?? null;
          setMachineId(fallbackId);
          writeStoredMachineId(fallbackId);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorText(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [machineId, rpc, snapshot],
  );

  React.useEffect(() => {
    void loadSnapshot({ force: false });
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadSnapshot({ force: false });
      }
    }, AUTO_REFRESH_MS);
    const onFocus = () => {
      void loadSnapshot({ force: false });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [loadSnapshot]);

  useRealtime("limits-changed", () => {
    void loadSnapshot({ force: false });
  });

  // Top bar displays "All" plus every discovered provider so users can still inspect
  // an individual provider on demand even if unavailable/hidden from "All".
  const headerProviders = React.useMemo(() => {
    if (!snapshot) return [];
    const visibleById = new Map(
      snapshot.visibleProviders.map((vp) => [vp.providerId, vp]),
    );
    const map = new Map<
      string,
      {
        providerId: string;
        providerName: string;
        logoUrl: string | null;
        icon: AccountObservation["icon"];
        iconTint: AccountObservation["iconTint"];
        tone: "critical" | "warning" | null;
      }
    >();
    for (const obs of snapshot.allObservations) {
      if (map.has(obs.providerId)) continue;
      const visible = visibleById.get(obs.providerId);
      map.set(obs.providerId, {
        providerId: obs.providerId,
        providerName: obs.providerName,
        logoUrl: obs.logoUrl,
        icon: obs.icon,
        iconTint: obs.iconTint,
        tone: visible ? toneForAccounts(visible.accounts) : null,
      });
    }
    return [...map.values()];
  }, [snapshot]);

  const activeProvider = React.useMemo(() => {
    if (selectedTab === ALL_TAB_ID || !snapshot) return null;
    const fromVisible = snapshot.visibleProviders.find(
      (p) => p.providerId === selectedTab,
    );
    if (fromVisible) return fromVisible;

    // Fallback when a provider is hidden in "All" or currently unavailable: show its
    // scoped accounts when the user explicitly clicks its icon tab in the header.
    const activeHostFilter =
      machineId ??
      (!snapshot.preferences.showAllMachines
        ? (snapshot.machines[0]?.id ?? null)
        : null);
    const matchingObs = snapshot.allObservations.filter((obs) => {
      if (obs.providerId !== selectedTab) return false;
      if (
        activeHostFilter &&
        obs.hostId !== null &&
        obs.hostId !== activeHostFilter
      ) {
        return false;
      }
      return true;
    });
    if (matchingObs.length === 0) return null;

    const first = matchingObs[0];
    const hiddenWindows = new Set(snapshot.preferences.hiddenWindows);
    const hiddenAccounts = new Set(snapshot.preferences.hiddenAccounts);
    const filteredObs = matchingObs.filter(
      (obs) => !hiddenAccounts.has(buildAccountToggleKey(obs)),
    );
    const displayList = filteredObs.length > 0 ? filteredObs : matchingObs;

    return {
      providerId: first.providerId,
      providerName: first.providerName,
      logoUrl: first.logoUrl,
      icon: first.icon,
      iconTint: first.iconTint,
      accounts: displayList.map((obs) => ({
        observation: obs,
        displayAccountLabel:
          snapshot.preferences.includeMachineName &&
          obs.hostName &&
          (activeHostFilter === null || displayList.length > 1)
            ? obs.accountEmail
              ? `${obs.hostName} · ${obs.accountEmail}`
              : obs.hostName
            : (obs.accountEmail ?? obs.accountLabel ?? obs.providerName),
        visibleWindows: obs.windows.filter((w) => !hiddenWindows.has(w.key)),
      })),
    };
  }, [machineId, selectedTab, snapshot]);

  const providersToRender = React.useMemo(() => {
    if (!snapshot) return [];
    if (selectedTab === ALL_TAB_ID) return snapshot.visibleProviders;
    return activeProvider ? [activeProvider] : [];
  }, [activeProvider, selectedTab, snapshot]);

  const handleSelectMachine = (nextId: string | null) => {
    setMachineId(nextId);
    writeStoredMachineId(nextId);
    void loadSnapshot({ force: false, targetMachineId: nextId });
  };

  const handleSelectAllTab = () => {
    setSelectedTab(ALL_TAB_ID);
    if (snapshot?.preferences.showAllMachines && machineId !== null) {
      handleSelectMachine(null);
    }
  };

  return (
    <div className="flex min-h-0 flex-col">
      <div
        data-provider-limits-header=""
        className="flex h-9 min-w-0 shrink-0 items-center gap-1 border-b border-sidebar-border px-1.5"
      >
        <div
          role="tablist"
          aria-label="Provider limits"
          className="flex min-w-0 shrink items-center gap-0.5 overflow-x-auto"
        >
          <button
            type="button"
            role="tab"
            title={
              snapshot?.preferences.showAllMachines
                ? "Show all providers across all machines"
                : "Show all providers for the selected machine"
            }
            aria-label="All"
            aria-selected={
              selectedTab === ALL_TAB_ID &&
              (!snapshot?.preferences.showAllMachines || machineId === null)
            }
            onClick={handleSelectAllTab}
            className={cn(
              "relative flex h-6 shrink-0 items-center justify-center rounded-md px-2 text-[10px] leading-[14px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
              selectedTab === ALL_TAB_ID
                ? "bg-sidebar-accent text-sidebar-foreground"
                : "text-muted-foreground hover:text-sidebar-foreground",
            )}
          >
            All
          </button>

          {headerProviders.map((provider) => {
            const selected = selectedTab === provider.providerId;
            return (
              <button
                key={provider.providerId}
                type="button"
                role="tab"
                title={provider.providerName}
                aria-label={provider.providerName}
                aria-selected={selected}
                onClick={() => setSelectedTab(provider.providerId)}
                className={cn(
                  "relative flex h-6 w-7 shrink-0 items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
                  selected
                    ? "bg-sidebar-accent text-sidebar-foreground"
                    : "group/tab text-muted-foreground hover:text-sidebar-foreground",
                )}
              >
                <ProviderGlyph
                  provider={provider}
                  tinted={selected}
                  className={cn(
                    "size-3.5",
                    !selected && "opacity-60 group-hover/tab:opacity-100",
                  )}
                />
                {provider.tone && !selected && selectedTab !== ALL_TAB_ID && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "absolute right-0.5 top-0.5 size-1.5 rounded-full ring-2 ring-sidebar",
                      provider.tone === "critical"
                        ? "bg-destructive"
                        : "bg-warning",
                    )}
                  />
                )}
              </button>
            );
          })}
        </div>

        <div className="flex min-w-0 flex-1 justify-end">
          {snapshot && (
            <MachinePicker
              machines={snapshot.machines}
              activeMachineId={machineId}
              showAllMachines={snapshot.preferences.showAllMachines}
              onSelect={handleSelectMachine}
            />
          )}
        </div>

        <button
          type="button"
          title="Refresh limits"
          aria-label="Refresh limits"
          disabled={refreshing}
          onClick={() => void loadSnapshot({ force: true })}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring disabled:opacity-50"
        >
          <BbIcon
            name="RotateCcw"
            aria-hidden="true"
            className={cn("size-3.5", refreshing && "animate-spin")}
          />
        </button>

        <button
          type="button"
          title="Collapse provider limits"
          aria-label="Collapse provider limits"
          onClick={dismiss}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
        >
          <BbIcon
            name="ChevronDown"
            aria-hidden="true"
            className="size-4"
          />
        </button>
      </div>

      <div
        role="tabpanel"
        className="min-h-0 max-h-96 overflow-y-auto p-2.5"
      >
        {errorText && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-[10px] leading-[14px] text-foreground">
            <span className="truncate">Couldn&apos;t refresh. {errorText}</span>
            <button
              type="button"
              onClick={() => void loadSnapshot({ force: true })}
              className="shrink-0 font-medium underline underline-offset-2"
            >
              Retry
            </button>
          </div>
        )}

        {loading && !snapshot ? (
          <div className="py-1 text-[10px] leading-[14px] text-muted-foreground">
            Loading provider limits...
          </div>
        ) : providersToRender.length === 0 ? (
          <div className="py-1.5 text-[10px] leading-[14px] text-muted-foreground">
            No visible limits. Adjust providers or quota rows in Settings.
          </div>
        ) : (
          <div className="grid grid-cols-[max-content_minmax(0,1fr)_max-content_max-content] items-center gap-x-3 gap-y-2.5">
            {providersToRender.map((provider, providerIdx) => (
              <div
                key={provider.providerId}
                className={cn(
                  "col-span-full grid grid-cols-subgrid gap-y-1.5",
                  providerIdx > 0 && "border-t border-sidebar-border pt-2.5",
                )}
              >
                {provider.accounts.map((account, accIdx) => {
                  const obs = account.observation;
                  return (
                    <React.Fragment
                      key={`${obs.resourceKey}-${obs.hostId ?? "shared"}-${accIdx}`}
                    >
                      <div
                        className={cn(
                          "col-span-full flex h-5 min-w-0 items-center gap-1.5",
                          accIdx > 0 && "pt-1.5",
                        )}
                      >
                        <ProviderGlyph
                          provider={provider}
                          tinted={true}
                          className="size-3 shrink-0"
                        />
                        <span
                          title={account.displayAccountLabel}
                          className="min-w-0 flex-1 truncate text-[10px] leading-[14px] font-medium text-sidebar-foreground"
                        >
                          {account.displayAccountLabel}
                        </span>
                        {obs.planLabel && (
                          <span className="shrink-0 rounded-sm bg-sidebar-border/60 px-1 py-0.5 text-[10px] leading-none text-muted-foreground">
                            {obs.planLabel}
                          </span>
                        )}
                      </div>

                      {obs.status !== "ok" ? (
                        <div className="col-span-full text-[10px] leading-[14px] text-muted-foreground">
                          {formatUnavailableReason(obs)}
                        </div>
                      ) : account.visibleWindows.length === 0 ? (
                        <div className="col-span-full text-[10px] leading-[14px] text-muted-foreground">
                          All quota lines hidden in Settings.
                        </div>
                      ) : (
                        account.visibleWindows.map((win) => {
                          const clamped = Math.max(
                            0,
                            Math.min(100, Math.round(win.usedPercent)),
                          );
                          const countdown = formatCompactCountdown(win.resetsAt);
                          return (
                            <div
                              key={win.key}
                              title={formatResetTooltip(win.resetsAt)}
                              className="col-span-full grid h-5 grid-cols-subgrid items-center text-[10px] leading-[14px]"
                            >
                              <span className="max-w-24 truncate text-muted-foreground">
                                {win.compactLabel}
                              </span>
                              <div
                                aria-hidden="true"
                                className="h-1 min-w-0 overflow-hidden rounded-full bg-sidebar-border"
                              >
                                <div
                                  className={cn(
                                    "h-full rounded-full transition-all",
                                    progressToneClass(win.usedPercent),
                                  )}
                                  style={{
                                    width: `${Math.max(2, clamped)}%`,
                                  }}
                                />
                              </div>
                              <span className="text-right tabular-nums text-sidebar-foreground">
                                {clamped}%
                              </span>
                              <span className="min-w-8 text-right tabular-nums text-muted-foreground">
                                {countdown ?? "—"}
                              </span>
                            </div>
                          );
                        })
                      )}
                    </React.Fragment>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function toggleArrayItem(items: readonly string[], key: string, visible: boolean): string[] {
  const next = new Set(items);
  if (visible) {
    next.delete(key);
  } else {
    next.add(key);
  }
  return [...next];
}

function SettingsPanel() {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = React.useState<SnapshotData | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);

  const loadSnapshot = React.useCallback(
    async (force = false) => {
      if (force) setRefreshing(true);
      try {
        const next = await rpc.call("limits_snapshot", {
          machineId: null,
          force,
        });
        setSnapshot(next);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [rpc],
  );

  React.useEffect(() => {
    void loadSnapshot(false);
  }, [loadSnapshot]);

  useRealtime("limits-changed", () => {
    void loadSnapshot(false);
  });

  const updatePrefs = React.useCallback(
    async (patch: Partial<LimitsPreferences>) => {
      if (!snapshot) return;
      const optimisticPrefs: LimitsPreferences = {
        ...snapshot.preferences,
        ...patch,
      };
      setSnapshot({ ...snapshot, preferences: optimisticPrefs });
      await rpc.call("limits_updatePreferences", patch);
      await loadSnapshot(false);
    },
    [loadSnapshot, rpc, snapshot],
  );

  const discoveredProviders = React.useMemo(() => {
    if (!snapshot) return [];
    const grouped = new Map<
      string,
      {
        providerId: string;
        providerName: string;
        logoUrl: string | null;
        icon: AccountObservation["icon"];
        iconTint: AccountObservation["iconTint"];
        accounts: Map<string, { toggleKey: string; label: string; status: string }>;
        windows: Map<string, { key: string; label: string; compactLabel: string }>;
      }
    >();

    for (const obs of snapshot.allObservations) {
      let entry = grouped.get(obs.providerId);
      if (!entry) {
        entry = {
          providerId: obs.providerId,
          providerName: obs.providerName,
          logoUrl: obs.logoUrl,
          icon: obs.icon,
          iconTint: obs.iconTint,
          accounts: new Map(),
          windows: new Map(),
        };
        grouped.set(obs.providerId, entry);
      }

      const accKey = buildAccountToggleKey(obs);
      if (!entry.accounts.has(accKey)) {
        const labelParts = [
          obs.hostName,
          obs.accountEmail ?? obs.accountLabel ?? null,
        ].filter(Boolean);
        entry.accounts.set(accKey, {
          toggleKey: accKey,
          label:
            labelParts.length > 0
              ? labelParts.join(" · ")
              : `${obs.providerName} account`,
          status: obs.status,
        });
      }

      for (const w of obs.windows) {
        if (!entry.windows.has(w.key)) {
          entry.windows.set(w.key, {
            key: w.key,
            label: w.label,
            compactLabel: w.compactLabel,
          });
        }
      }
    }
    return [...grouped.values()];
  }, [snapshot]);

  if (loading || !snapshot) {
    return (
      <div className="text-sm text-muted-foreground">
        Loading provider limits configuration...
      </div>
    );
  }

  const prefs = snapshot.preferences;
  const hiddenProviders = new Set(prefs.hiddenProviders);
  const hiddenAccounts = new Set(prefs.hiddenAccounts);
  const hiddenWindows = new Set(prefs.hiddenWindows);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-4">
        <div className="text-sm font-medium text-foreground">
          Discovered providers &amp; quota lines ({discoveredProviders.length})
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={refreshing}
          onClick={() => void loadSnapshot(true)}
        >
          <BbIcon
            name="RotateCcw"
            className={cn("size-3.5", refreshing && "animate-spin")}
          />
          {refreshing ? "Refreshing..." : "Refresh providers"}
        </Button>
      </div>

      <div className="space-y-3">

        {discoveredProviders.length === 0 ? (
          <div className="rounded-lg border border-border p-4 text-xs text-muted-foreground">
            No usage providers discovered yet. Click Refresh providers above once your agents are connected.
          </div>
        ) : (
          <div className="space-y-3">
            {discoveredProviders.map((provider) => {
              const providerVisible = !hiddenProviders.has(provider.providerId);
              return (
                <div
                  key={provider.providerId}
                  className="space-y-3 rounded-lg border border-border p-4"
                >
                  <label className="flex cursor-pointer items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <Checkbox
                        checked={providerVisible}
                        onCheckedChange={(checked) =>
                          void updatePrefs({
                            hiddenProviders: toggleArrayItem(
                              prefs.hiddenProviders,
                              provider.providerId,
                              checked === true,
                            ),
                          })
                        }
                      />
                      <ProviderGlyph
                        provider={provider}
                        tinted={true}
                        className="size-4"
                      />
                      <span className="text-sm font-medium text-foreground">
                        {provider.providerName}
                      </span>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {providerVisible ? "Shown in All" : "Hidden from All"}
                    </span>
                  </label>

                  {provider.accounts.size > 0 && (
                    <div className="space-y-1.5 border-t border-border/60 pt-2.5 pl-6">
                      <div className="text-xs font-medium text-muted-foreground">
                        Accounts
                      </div>
                      {[...provider.accounts.values()].map((acc) => {
                        const checked = !hiddenAccounts.has(acc.toggleKey);
                        return (
                          <label
                            key={acc.toggleKey}
                            className="flex cursor-pointer items-center justify-between gap-2 text-xs"
                          >
                            <span className="flex items-center gap-2">
                              <Checkbox
                                checked={checked}
                                onCheckedChange={(value) =>
                                  void updatePrefs({
                                    hiddenAccounts: toggleArrayItem(
                                      prefs.hiddenAccounts,
                                      acc.toggleKey,
                                      value === true,
                                    ),
                                  })
                                }
                              />
                              <span className="text-foreground">{acc.label}</span>
                            </span>
                            {acc.status !== "ok" && (
                              <span className="text-muted-foreground">
                                ({acc.status})
                              </span>
                            )}
                          </label>
                        );
                      })}
                    </div>
                  )}

                  {provider.windows.size > 0 && (
                    <div className="space-y-1.5 border-t border-border/60 pt-2.5 pl-6">
                      <div className="text-xs font-medium text-muted-foreground">
                        Quota lines
                      </div>
                      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                        {[...provider.windows.values()].map((w) => {
                          const checked = !hiddenWindows.has(w.key);
                          return (
                            <label
                              key={w.key}
                              className="flex cursor-pointer items-center gap-2 text-xs"
                            >
                              <Checkbox
                                checked={checked}
                                onCheckedChange={(value) =>
                                  void updatePrefs({
                                    hiddenWindows: toggleArrayItem(
                                      prefs.hiddenWindows,
                                      w.key,
                                      value === true,
                                    ),
                                  })
                                }
                              />
                              <span className="text-foreground">
                                {w.compactLabel}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.experimental_icons.register({
    name: "provider-limits-gauge",
    component: ProviderLimitsFooterIcon,
  });

  app.slots.experimental_providerIcon({
    providerKind: "agent",
    providerId: "Antigravity",
    icon: AntigravityMark,
  });

  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "provider-limits",
    label: "Provider limits",
    icon: "provider-limits-gauge",
    component: SidebarLimitsCard,
  });

  app.slots.settingsSection({
    id: "provider-limits",
    title: "Provider Limits",
    description:
      "Configure multi-machine aggregation, provider visibility, accounts, and individual quota lines.",
    component: SettingsPanel,
  });
});
