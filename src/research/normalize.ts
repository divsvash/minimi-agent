import { ids } from "../core/ids.js";
import type { NormalizedValue } from "../contracts/schemas.js";

/**
 * obs-norm/1 (architecture §9). Deterministic, versioned canonicalization.
 * No source date is ever invented: absent dates hash as empty fields.
 */
export const OBS_NORM_VERSION = 1;

const TRACKING_PARAM = /^(utm_|gclid$|fbclid$)/i;
const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443" };

export function canonicalUrl(raw: string): string {
  const url = new URL(raw);
  const protocol = url.protocol.toLowerCase();
  const host = url.hostname.toLowerCase();
  const port = url.port && url.port !== DEFAULT_PORTS[protocol] ? `:${url.port}` : "";
  for (const key of [...url.searchParams.keys()]) if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
  const params = [...url.searchParams.entries()]
    .map(([key, value]) => [normalizeText(key), normalizeParam(value)] as const)
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  return `${protocol}//${host}${port}${path}${params ? `?${params}` : ""}`;
}

function normalizeText(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Decode unreserved characters, uppercase the hex of everything else. */
function normalizeParam(value: string): string {
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const char = String.fromCharCode(byte);
    out += /[A-Za-z0-9._~-]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

const CURRENCIES = new Set(["USD", "EUR", "GBP", "INR", "JPY", "CAD", "AUD"]);
const BILLING: Record<string, string> = {
  monthly: "monthly", month: "monthly", mo: "monthly", "/mo": "monthly", "per month": "monthly",
  annual: "annual", yearly: "annual", year: "annual", yr: "annual", "/yr": "annual", "per year": "annual",
  one_time: "one_time", oneoff: "one_time", lifetime: "one_time",
  usage: "usage", metered: "usage", "per usage": "usage",
};
const REGIONS: Record<string, string> = { us: "US", usa: "US", "united states": "US", eu: "EU", europe: "EU", uk: "GB", "united kingdom": "GB" };
const PLANS: Record<string, string> = { team: "team", pro: "pro", professional: "pro", enterprise: "enterprise", free: "free", starter: "starter" };
const EDITIONS: Record<string, string> = { community: "community", cloud: "cloud", self_hosted: "self_hosted", selfhosted: "self_hosted" };

const mapped = (raw: string, table: Record<string, string>): string => {
  const key = normalizeText(raw);
  // Idempotent: values already normalized must not be prefixed twice when a
  // store hands back canonical dimensions to the comparison engine.
  if (key.startsWith("unmapped:")) return key;
  return table[key] ?? `unmapped:${key}`;
};

export const normalizeCurrency = (raw: string): string => {
  const code = raw.trim().toUpperCase();
  if (CURRENCIES.has(code)) return code;
  const key = normalizeText(raw);
  return key.startsWith("unmapped:") ? key : `unmapped:${key}`;
};
export const normalizeBillingPeriod = (raw: string): string => mapped(raw, BILLING);
export const normalizeRegion = (raw: string): string => mapped(raw, REGIONS);
export const normalizePlan = (raw: string): string => mapped(raw, PLANS);
export const normalizeEdition = (raw: string): string => mapped(raw, EDITIONS);

/** Per-attribute dimension values, per obs-norm/1 (not just case folding). */
export function normalizeDimensionValue(key: string, value: string): string {
  switch (normalizeText(key)) {
    case "currency": return normalizeCurrency(value);
    case "billingperiod": return normalizeBillingPeriod(value);
    case "billingunit": return normalizeBillingPeriod(value);
    case "plan": return normalizePlan(value);
    case "edition": return normalizeEdition(value);
    case "region": return normalizeRegion(value);
    default: return normalizeText(value);
  }
}

export function normalizeDimensions(dimensions: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(dimensions).sort()) {
    const normalizedKey = normalizeText(key);
    out[normalizedKey] = normalizeDimensionValue(normalizedKey, dimensions[key]!);
  }
  return out;
}

/** Canonical JSON with sorted keys, used for structured values and hashes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const valueHash = (value: NormalizedValue): string =>
  ids.sha256(canonicalJson(value));
export const dimHash = (dimensions: Record<string, string>): string =>
  ids.sha256(canonicalJson(normalizeDimensions(dimensions)));

export function obsKey(args: {
  subjectId: string;
  attribute: string;
  dimensions: Record<string, string>;
  canonicalSourceUrl: string;
  sourceEffectiveAt: string | null;
  sourcePublishedAt: string | null;
  value: NormalizedValue;
  obsNormVersion?: number;
}): string {
  return "obs:" + ids.sha256([
    args.subjectId,
    normalizeText(args.attribute),
    dimHash(args.dimensions),
    canonicalUrl(args.canonicalSourceUrl),
    args.sourceEffectiveAt ?? "",
    args.sourcePublishedAt ?? "",
    valueHash(args.value),
    String(args.obsNormVersion ?? OBS_NORM_VERSION),
  ].join("|"));
}

/** Parse decimal amounts to minor units without floating point drift. */
export function toMinorUnits(raw: string | number): number {
  const text = String(raw).trim().replace(/,/g, "");
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) throw new Error(`invalid monetary amount: ${raw}`);
  const minor = Number(match[2]) * 100 + Number((match[3] ?? "0").padEnd(2, "0"));
  return match[1] === "-" ? -minor : minor;
}
