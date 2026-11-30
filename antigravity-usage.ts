import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { HostQuotaWindow, HostUsageState } from "./contract.js";

const execFileAsync = promisify(execFile);

const DAILY_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
const FALLBACK_BASE_URL = "https://cloudcode-pa.googleapis.com";
const REFRESH_URL = "https://oauth2.googleapis.com/token";
const CLIENT_ID =
  "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const USER_AGENT = "antigravity/cli/1.5.20 (aidev_client; auth_method=consumer)";
const WINDOWS_KEYRING_TARGET = "gemini:antigravity";
const KEYCHAIN_FAILURE_CACHE_MS = 5 * 60_000;
const EPOCH_ZERO_RE = /^1970-01-01T00:00:00(?:\.0+)?Z$/;

export interface StoredToken {
  token?: { access_token?: string; refresh_token?: string; expiry?: string };
  id_token?: string;
  id_token_email?: string;
  auth_method?: string;
}

export interface LoadCodeAssistResponse {
  cloudaicompanionProject?: string | null;
  currentTier?: { id?: string; name?: string } | null;
  paidTier?: { id?: string; name?: string } | null;
}

export interface QuotaBucket {
  id?: string;
  bucketId?: string;
  name?: string;
  displayName?: string;
  window?: string;
  remainingFraction?: number;
  remaining_fraction?: number;
  resetTime?: string | null;
  reset_time?: string | null;
  disabled?: boolean;
}

export interface QuotaGroup {
  name?: string;
  displayName?: string;
  buckets?: QuotaBucket[];
}

export interface QuotaSummary {
  groups?: QuotaGroup[];
}

export interface QuotaDetailedBucket {
  modelId?: string;
  tokenType?: string;
  remainingFraction?: number;
  remaining_fraction?: number;
  resetTime?: string | null;
  reset_time?: string | null;
}

export interface QuotaDetailed {
  buckets?: QuotaDetailedBucket[];
}

interface HubInfo {
  pid?: number;
  httpPort?: number;
  csrfToken?: string;
}

let macKeychainCache: { value: StoredToken | null; expiresAt: number } | null = null;
let macKeychainReadInFlight: Promise<StoredToken | null> | null = null;

function tokenExpiryMs(stored: StoredToken): number | null {
  const expiry = stored.token?.expiry;
  if (!expiry) return null;
  const normalized = expiry.replace(/(\.\d{3})\d+/, "$1");
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function isTokenExpired(stored: StoredToken): boolean {
  const expiryMs = tokenExpiryMs(stored);
  return expiryMs !== null && expiryMs - Date.now() < 60_000;
}

function cacheMacKeychainValue(value: StoredToken | null): StoredToken | null {
  const now = Date.now();
  const expiryMs = value ? tokenExpiryMs(value) : null;
  macKeychainCache = {
    value,
    expiresAt:
      expiryMs && expiryMs > now + 60_000
        ? expiryMs - 60_000
        : now + KEYCHAIN_FAILURE_CACHE_MS,
  };
  return value;
}

function normalizeResetTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || EPOCH_ZERO_RE.test(trimmed)) return null;
  const ts = Date.parse(trimmed);
  return Number.isFinite(ts) && ts > 0 ? trimmed : null;
}

function clampUsedPercent(remainingFraction: number | undefined): number {
  const remaining =
    typeof remainingFraction === "number" && Number.isFinite(remainingFraction)
      ? Math.min(1, Math.max(0, remainingFraction))
      : 1;
  return Math.max(0, Math.min(100, Math.round((1 - remaining) * 100)));
}

export function resolveAccountEmail(stored: StoredToken | null): string | null {
  if (!stored) return null;
  if (stored.id_token_email && typeof stored.id_token_email === "string") {
    return stored.id_token_email;
  }
  if (!stored.id_token) return null;
  try {
    const payload = stored.id_token.split(".")[1];
    if (!payload) return null;
    const claims = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as { email?: unknown };
    return typeof claims.email === "string" ? claims.email : null;
  } catch {
    return null;
  }
}

export function normalizeQuotaWindows(
  summary: QuotaSummary | null,
  detailed: QuotaDetailed | null,
): HostQuotaWindow[] {
  const byId = new Map<string, HostQuotaWindow>();

  const putWindow = (win: HostQuotaWindow) => {
    byId.set(win.id, win);
  };

  for (const group of summary?.groups ?? []) {
    const groupName = (group.displayName ?? group.name ?? "").trim();
    const isGemini = /gemini/iu.test(groupName);
    const isClaudeGpt = /claude|gpt/iu.test(groupName);

    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled === true) continue;
      const bucketId = (bucket.bucketId ?? bucket.id ?? "").trim();
      const rawName = (bucket.displayName ?? bucket.name ?? "").trim();
      const winToken = (bucket.window ?? "").trim().toLowerCase();
      const lower = `${winToken} ${bucketId.toLowerCase()} ${rawName.toLowerCase()}`;

      const is5h =
        winToken === "5h" ||
        winToken === "five-hour" ||
        lower.includes("5h") ||
        lower.includes("five hour") ||
        lower.includes("5-hour");
      const isWeekly = winToken === "weekly" || lower.includes("weekly");
      const isDaily = winToken === "daily" || lower.includes("daily");

      let model: string | null = groupName || null;
      if (isGemini || bucketId.includes("gemini")) model = "Gemini";
      else if (isClaudeGpt || bucketId.includes("3p")) model = "Claude/GPT";

      let kind: HostQuotaWindow["kind"] = "custom";
      let label = rawName || groupName || "Limit";
      if (is5h) {
        kind = "five-hour";
        label = model ? `Five-hour limit · ${model}` : "Five-hour limit";
      } else if (isWeekly) {
        kind = "weekly";
        label = model ? `Weekly · ${model}` : "Weekly limit";
      } else if (isDaily) {
        kind = "daily";
        label = model ? `Daily · ${model}` : "Daily limit";
      } else if (model && rawName) {
        label = `${model} · ${rawName}`;
      }

      const id =
        bucketId ||
        `${(model ?? "other").toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${kind}`;

      putWindow({
        id,
        kind,
        label,
        model,
        usedPercent: clampUsedPercent(
          bucket.remainingFraction ?? bucket.remaining_fraction,
        ),
        resetsAt: normalizeResetTime(bucket.resetTime ?? bucket.reset_time),
      });
    }
  }

  // Fallback for Gemini 5-hour window from detailed per-model buckets if summary omitted it.
  if (![...byId.values()].some((w) => w.model === "Gemini" && w.kind === "five-hour")) {
    const buckets = detailed?.buckets ?? [];
    const geminiBucket =
      buckets.find((b) => b.modelId === "gemini-3.8-flash-tiered") ??
      buckets.find((b) => b.modelId?.startsWith("gemini-4")) ??
      buckets.find((b) => b.modelId?.startsWith("gemini-3")) ??
      buckets.find((b) => b.modelId?.startsWith("gemini-"));

    if (geminiBucket) {
      putWindow({
        id: "gemini-5h",
        kind: "five-hour",
        label: "Five-hour limit · Gemini",
        model: "Gemini",
        usedPercent: clampUsedPercent(
          geminiBucket.remainingFraction ?? geminiBucket.remaining_fraction,
        ),
        resetsAt: normalizeResetTime(
          geminiBucket.resetTime ?? geminiBucket.reset_time,
        ),
      });
    }
  }

  const orderWeight = (w: HostQuotaWindow): number => {
    const modelScore =
      w.model === "Gemini" ? 0 : w.model === "Claude & GPT" ? 10 : 20;
    const kindScore =
      w.kind === "five-hour"
        ? 0
        : w.kind === "weekly"
          ? 1
          : w.kind === "daily"
            ? 2
            : 3;
    return modelScore + kindScore;
  };

  return [...byId.values()].sort((a, b) => orderWeight(a) - orderWeight(b));
}

async function readStoredTokenFromMacKeychain(): Promise<StoredToken | null> {
  if (process.platform !== "darwin") return null;
  if (macKeychainCache && macKeychainCache.expiresAt > Date.now()) {
    return macKeychainCache.value;
  }
  if (macKeychainReadInFlight) return macKeychainReadInFlight;

  macKeychainReadInFlight = (async () => {
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"],
        { timeout: 5_000, encoding: "utf8" },
      );
      let text = stdout.trim();
      if (!text) return cacheMacKeychainValue(null);
      if (text.startsWith("go-keyring-base64:")) {
        text = Buffer.from(
          text.slice("go-keyring-base64:".length),
          "base64",
        ).toString("utf8");
      }
      const parsed = JSON.parse(text) as StoredToken;
      return cacheMacKeychainValue(parsed);
    } catch {
      return cacheMacKeychainValue(null);
    }
  })().finally(() => {
    macKeychainReadInFlight = null;
  });

  return macKeychainReadInFlight;
}

async function readStoredTokenFromWindowsKeyring(): Promise<StoredToken | null> {
  if (process.platform !== "win32") return null;
  try {
    const script = `
Add-Type -TypeDefinition @"
using System;using System.Runtime.InteropServices;using System.Text;
public static class CredReader {
  [DllImport("Advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern bool CredReadW(string t,uint type,uint flags,out IntPtr p);
  [DllImport("Advapi32.dll")] static extern void CredFree(IntPtr p);
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
  struct CRED{public uint F,T;public string TN,C;public ulong LW;public uint BS;public IntPtr B;public uint P,AC;public IntPtr A;public string TA,U;}
  public static string Read(string target){
    IntPtr p;if(!CredReadW(target,1,0,out p))return null;
    try{var c=Marshal.PtrToStructure<CRED>(p);if(c.BS==0)return "";var b=new byte[c.BS];Marshal.Copy(c.B,b,0,(int)c.BS);return Encoding.UTF8.GetString(b);}
    finally{CredFree(p);}
  }
}
"@ -ErrorAction Stop
$v=[CredReader]::Read("${WINDOWS_KEYRING_TARGET}");if($v){Write-Output $v}else{exit 1}
`.trim();
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 8_000, encoding: "utf8", windowsHide: true },
    );
    const trimmed = stdout.trim();
    return trimmed ? (JSON.parse(trimmed) as StoredToken) : null;
  } catch {
    return null;
  }
}

async function findActiveHub(): Promise<HubInfo | null> {
  const candidateDirs = [
    join(homedir(), ".gemini", "antigravity", "daemon"),
    join(homedir(), ".gemini", "antigravity-cli", "daemon"),
    join(homedir(), ".gemini", "daemon"),
  ];
  for (const dir of candidateDirs) {
    try {
      const files = await readdir(dir);
      for (const file of files) {
        if (!file.startsWith("hub_") || !file.endsWith(".json")) continue;
        const content = await readFile(join(dir, file), "utf8");
        const info = JSON.parse(content) as HubInfo;
        if (!info.httpPort || !info.csrfToken) continue;
        if (typeof info.pid === "number") {
          try {
            process.kill(info.pid, 0);
          } catch {
            continue;
          }
        }
        return info;
      }
    } catch {
      // Directory missing or unreadable.
    }
  }
  return null;
}

async function fetchSummaryFromHub(
  hub: HubInfo,
  fetcher: typeof fetch,
): Promise<QuotaSummary | null> {
  try {
    const res = await fetcher(
      `http://127.0.0.1:${hub.httpPort}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Codeium-Csrf-Token": hub.csrfToken!,
        },
        body: JSON.stringify({ force_refresh: true }),
        signal: AbortSignal.timeout(4_000),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { response?: QuotaSummary };
    return data?.response ?? (data as QuotaSummary);
  } catch {
    return null;
  }
}

async function resolveAgyBinary(preferredCli?: string): Promise<string | null> {
  const binName = process.platform === "win32" ? "agy.exe" : "agy";
  const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const candidates = [
    preferredCli,
    ...pathDirs.map((dir) => join(dir.replace(/^"(.*)"$/, "$1"), binName)),
    join(homedir(), ".local", "bin", binName),
    join(homedir(), ".gemini", "antigravity", "bin", binName),
    join(homedir(), ".gemini", "antigravity-cli", "bin", binName),
    ...(process.platform === "darwin"
      ? ["/Applications/Gemini.app/Contents/Helpers/agy"]
      : []),
  ].filter((c): c is string => Boolean(c));

  const checkMode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  for (const candidate of candidates) {
    if (candidate === "agy") {
      try {
        const resolver = process.platform === "win32" ? "where.exe" : "which";
        await execFileAsync(resolver, ["agy"], { timeout: 3_000, windowsHide: true });
        return "agy";
      } catch {
        continue;
      }
    }
    try {
      await access(candidate, checkMode);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

async function refreshViaAgyCli(preferredCli?: string): Promise<void> {
  const bin = await resolveAgyBinary(preferredCli);
  if (!bin) return;
  try {
    await execFileAsync(bin, ["models"], {
      timeout: 10_000,
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, NO_COLOR: "1" },
    });
  } catch {
    // Side effect on stored token is checked on re-read.
  }
}

async function refreshedAccessToken(
  refreshToken: string,
  fetcher: typeof fetch,
): Promise<string | null> {
  const clientSecret = process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
  if (!clientSecret) return null;
  try {
    const response = await fetcher(REFRESH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { access_token?: unknown };
    return typeof body.access_token === "string" ? body.access_token : null;
  } catch {
    return null;
  }
}

async function postCloudCode(
  path: string,
  accessToken: string,
  fetcher: typeof fetch,
  body: object,
  baseOverride?: string,
): Promise<Response | null> {
  const bases = baseOverride
    ? [baseOverride.replace(/\/+$/, "")]
    : [DAILY_BASE_URL, FALLBACK_BASE_URL];

  let lastResponse: Response | null = null;
  for (const base of bases) {
    try {
      const res = await fetcher(`${base}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(12_000),
      });
      if (res.ok || res.status === 401 || res.status === 403) {
        return res;
      }
      lastResponse = res;
    } catch {
      // Try fallback base URL.
    }
  }
  return lastResponse;
}

async function fetchCloudCodeUsage(
  accessToken: string,
  fetcher: typeof fetch,
  baseOverride?: string,
): Promise<{
  project: string;
  planLabel: string | null;
  summary: QuotaSummary | null;
  detailed: QuotaDetailed | null;
  errorStatus?: number;
}> {
  const loadRes = await postCloudCode(
    "/v1internal:loadCodeAssist",
    accessToken,
    fetcher,
    { metadata: { ideType: "ANTIGRAVITY" } },
    baseOverride,
  );

  if (loadRes?.status === 401 || loadRes?.status === 403) {
    return {
      project: "aicode-consumers",
      planLabel: null,
      summary: null,
      detailed: null,
      errorStatus: loadRes.status,
    };
  }

  let project = "aicode-consumers";
  let planLabel: string | null = "Antigravity";
  if (loadRes?.ok) {
    const loadJson = (await loadRes.json().catch(() => null)) as LoadCodeAssistResponse | null;
    if (loadJson?.cloudaicompanionProject) {
      project = loadJson.cloudaicompanionProject;
    }
    const tierName = loadJson?.paidTier?.name ?? loadJson?.currentTier?.name;
    if (tierName && tierName.trim()) {
      planLabel = tierName.trim();
    }
  }

  const summaryRes = await postCloudCode(
    "/v1internal:retrieveUserQuotaSummary",
    accessToken,
    fetcher,
    { project },
    baseOverride,
  );

  if (summaryRes?.status === 401 || summaryRes?.status === 403) {
    return {
      project,
      planLabel,
      summary: null,
      detailed: null,
      errorStatus: summaryRes.status,
    };
  }

  const summary = summaryRes?.ok
    ? ((await summaryRes.json().catch(() => null)) as QuotaSummary | null)
    : null;

  // Query detailed buckets only if summary lacks a Gemini 5-hour or weekly window.
  const hasGemini5h = (summary?.groups ?? []).some(
    (g) =>
      /gemini/iu.test(g.displayName ?? g.name ?? "") &&
      (g.buckets ?? []).some(
        (b) => b.window === "5h" || (b.bucketId ?? b.id ?? "").includes("5h"),
      ),
  );

  let detailed: QuotaDetailed | null = null;
  if (!hasGemini5h) {
    const detailedRes = await postCloudCode(
      "/v1internal:retrieveUserQuota",
      accessToken,
      fetcher,
      { project },
      baseOverride,
    );
    if (detailedRes?.ok) {
      detailed = (await detailedRes.json().catch(() => null)) as QuotaDetailed | null;
    }
  }

  return { project, planLabel, summary, detailed };
}

function errorState(message: string): HostUsageState {
  return {
    status: "error",
    accountEmail: null,
    planLabel: null,
    message,
  };
}

export interface WindowFilterSettings {
  showGeminiFiveHour: boolean;
  showGeminiWeekly: boolean;
  showClaudeGptFiveHour: boolean;
  showClaudeGptWeekly: boolean;
}

export function isWindowEnabled(
  window: Pick<HostQuotaWindow, "model" | "kind">,
  cfg: WindowFilterSettings,
): boolean {
  if (window.model === "Gemini") {
    if (window.kind === "five-hour") return cfg.showGeminiFiveHour;
    if (window.kind === "weekly") return cfg.showGeminiWeekly;
  }
  if (window.model === "Claude/GPT") {
    if (window.kind === "five-hour") return cfg.showClaudeGptFiveHour;
    if (window.kind === "weekly") return cfg.showClaudeGptWeekly;
  }
  return true;
}

export function filterQuotaWindows(
  windows: readonly HostQuotaWindow[],
  cfg: WindowFilterSettings,
): HostQuotaWindow[] {
  return windows.filter((w) => isWindowEnabled(w, cfg));
}

export async function readAntigravityUsage(options: {
  tokenPath?: string;
  fetcher?: typeof fetch;
  agyCli?: string;
  baseUrl?: string;
} = {}): Promise<HostUsageState> {
  const tokenPath =
    options.tokenPath ??
    process.env.ANTIGRAVITY_TOKEN_PATH ??
    join(homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
  const fetcher = options.fetcher ?? fetch;

  async function readToken(): Promise<StoredToken | null> {
    let fromFile: StoredToken | null = null;
    try {
      fromFile = JSON.parse(await readFile(tokenPath, "utf8")) as StoredToken;
    } catch (cause) {
      const code =
        cause && typeof cause === "object" && "code" in cause ? cause.code : null;
      if (code !== "ENOENT") throw cause;
    }

    if (fromFile && !isTokenExpired(fromFile)) return fromFile;
    if (process.platform === "darwin") {
      const fromMac = await readStoredTokenFromMacKeychain();
      if (fromMac) return fromMac;
    }
    if (process.platform === "win32") {
      const fromWindows = await readStoredTokenFromWindowsKeyring();
      if (fromWindows) return fromWindows;
    }
    return fromFile;
  }

  let stored: StoredToken | null;
  try {
    stored = await readToken();
  } catch {
    return errorState("Could not read Antigravity authentication token.");
  }

  if (!stored) {
    const agyInstalled = (await resolveAgyBinary(options.agyCli)) !== null;
    return {
      status: agyInstalled ? "unauthenticated" : "not_installed",
      accountEmail: null,
      planLabel: null,
    };
  }

  let accessToken = stored.token?.access_token;
  if (!accessToken) {
    return { status: "unauthenticated", accountEmail: null, planLabel: null };
  }

  if (isTokenExpired(stored)) {
    if (process.platform !== "darwin") {
      await refreshViaAgyCli(options.agyCli);
    }
    try {
      const refreshed = await readToken();
      if (refreshed?.token?.access_token) {
        stored = refreshed;
        accessToken = refreshed.token.access_token;
      }
    } catch {
      // Proceed with existing token and let 401 handler retry if needed.
    }
  }

  try {
    let result = await fetchCloudCodeUsage(accessToken, fetcher, options.baseUrl);

    if (result.errorStatus === 401) {
      let refreshedToken: string | null = null;
      if (stored.token?.refresh_token) {
        refreshedToken = await refreshedAccessToken(
          stored.token.refresh_token,
          fetcher,
        );
      }
      if (!refreshedToken) {
        if (process.platform === "darwin") macKeychainCache = null;
        else await refreshViaAgyCli(options.agyCli);
        try {
          const reread = await readToken();
          refreshedToken = reread?.token?.access_token ?? null;
          if (reread) stored = reread;
        } catch {
          // Ignore re-read error.
        }
      }
      if (!refreshedToken) {
        return { status: "expired", accountEmail: null, planLabel: null };
      }
      accessToken = refreshedToken;
      result = await fetchCloudCodeUsage(accessToken, fetcher, options.baseUrl);
    }

    if (result.errorStatus === 401 || result.errorStatus === 403) {
      return { status: "expired", accountEmail: null, planLabel: null };
    }

    let summary = result.summary;
    const detailed = result.detailed;

    if (!summary && !detailed && !options.baseUrl) {
      const hub = await findActiveHub();
      if (hub) {
        summary = await fetchSummaryFromHub(hub, fetcher);
      }
    }

    if (!summary && !detailed) {
      return errorState("Antigravity quota request failed.");
    }

    const windows = normalizeQuotaWindows(summary, detailed);
    if (windows.length === 0) {
      return errorState("Antigravity returned no quota windows.");
    }

    return {
      status: "ok",
      accountEmail: resolveAccountEmail(stored),
      planLabel: result.planLabel,
      windows,
    };
  } catch (cause) {
    return errorState(cause instanceof Error ? cause.message : String(cause));
  }
}
