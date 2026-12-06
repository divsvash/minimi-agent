import { z } from "zod";
import { ValidationError } from "../core/errors.js";
import type { AttributeExtraction, AttributeExtractor, LLMProvider } from "../contracts/ports.js";
import { ids } from "../core/ids.js";
import type { NormalizedValue } from "../contracts/schemas.js";
import { normalizeBillingPeriod, normalizeCurrency, toMinorUnits } from "./normalize.js";

/**
 * Honest coverage statement. Only these structured representations are
 * deterministic. Unstructured pages require an injected LLM provider, and even
 * then only scalar values (pricing.amount / software.version) are produced —
 * no prices, dates or dimensions are inferred from free text.
 */
export const SUPPORTED_EXTRACTION_DOMAINS = {
  "pricing.amount": "JSON-LD Offer (price, priceCurrency) or product:price meta tags",
  "software.version": "JSON-LD softwareVersion/version, datePublished, featureList; product:version meta",
  "hosting.cost": "JSON-LD Offer with explicit provider, plan, billing unit and currency",
  "feature.availability": "JSON-LD feature, plan and explicit available flag",
} as const;
export type SupportedDomain = keyof typeof SUPPORTED_EXTRACTION_DOMAINS;

const isSupported = (attribute: string): attribute is SupportedDomain =>
  Object.prototype.hasOwnProperty.call(SUPPORTED_EXTRACTION_DOMAINS, attribute);

/** Untrusted model output; validated before anything is persisted. */
const LLMExtractionSchema = z.object({
  value: z.union([z.string(), z.number(), z.boolean()]),
  rawValue: z.union([z.string(), z.number(), z.boolean()]).nullable().optional(),
  confidence: z.number().min(0).max(1),
  dimensions: z.record(z.string()).optional(),
});

type Obj = Record<string, unknown>;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const hashFields = (fields: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, ids.sha256(String(value))]));

const jsonLdObjects = (html: string): Obj[] => {
  const out: Obj[] = [];
  for (const block of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(block[1]!) as unknown;
      const push = (value: unknown): void => {
        if (Array.isArray(value)) value.forEach(push);
        else if (value && typeof value === "object") out.push(value as Obj);
      };
      const root = parsed as Obj;
      push(root["@graph"] ?? root);
      if (root.offers !== undefined) push(root.offers);
    } catch { /* malformed JSON-LD is not evidence */ }
  }
  return out;
};

const meta = (html: string, names: readonly string[]): string | undefined => {
  for (const name of names) {
    const found = new RegExp(
      `<meta[^>]+(?:property|name)=["']${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'][^>]+content=["']([^"']+)["']`,
      "i",
    ).exec(html);
    if (found) return found[1];
  }
  return undefined;
};

const amountMinor = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value * 100);
  const raw = text(value);
  if (!raw) return null;
  try { return toMinorUnits(raw); } catch { return null; }
};

function pricing(input: { text: string; dimensions: Record<string, string> }): AttributeExtraction | null {
  for (const obj of jsonLdObjects(input.text)) {
    const rawPrice = obj.price ?? obj.lowPrice;
    const rawCurrency = text(obj.priceCurrency) ?? text(input.dimensions.currency);
    const minor = amountMinor(rawPrice);
    if (minor === null || !rawCurrency) continue;
    return {
      value: {
        kind: "pricing.amount", amountMinor: minor, currency: normalizeCurrency(rawCurrency),
        billingPeriod: normalizeBillingPeriod(text(obj.billingDuration) ?? text(input.dimensions.billingPeriod) ?? "monthly"),
        plan: text(obj.name) ?? text(input.dimensions.plan) ?? "unknown",
        ...(text(obj.edition) ?? text(input.dimensions.edition)
          ? { edition: text(obj.edition) ?? text(input.dimensions.edition)! } : {}),
        ...(text(obj.region) ?? text(input.dimensions.region)
          ? { region: text(obj.region) ?? text(input.dimensions.region)! } : {}),
      },
      rawValue: rawPrice as string | number,
      confidence: 1,
      fieldHashes: hashFields({ price: rawPrice!, currency: rawCurrency }),
      method: "api",
    };
  }
  const metaPrice = meta(input.text, ["product:price:amount"]);
  const metaCurrency = meta(input.text, ["product:price:currency"]) ?? text(input.dimensions.currency);
  const minor = amountMinor(metaPrice);
  if (metaPrice && metaCurrency && minor !== null) {
    return {
      value: {
        kind: "pricing.amount", amountMinor: minor, currency: normalizeCurrency(metaCurrency),
        billingPeriod: normalizeBillingPeriod(text(input.dimensions.billingPeriod) ?? "monthly"),
        plan: text(input.dimensions.plan) ?? "unknown",
      },
      rawValue: metaPrice, confidence: 0.9,
      fieldHashes: hashFields({ price: metaPrice, currency: metaCurrency }),
      method: "selector",
    };
  }
  return null;
}

function version(input: { text: string; dimensions: Record<string, string> }): AttributeExtraction | null {
  for (const obj of jsonLdObjects(input.text)) {
    const raw = text(obj.softwareVersion) ?? text(obj.version);
    if (!raw) continue;
    const releasedAt = text(obj.datePublished) ?? text(input.dimensions.releasedAt);
    const features = Array.isArray(obj.featureList)
      ? obj.featureList.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
      : [];
    return {
      value: {
        kind: "software.version", version: raw,
        releasedAt: releasedAt ?? null,
        ...(text(obj.edition) ?? text(input.dimensions.edition)
          ? { edition: text(obj.edition) ?? text(input.dimensions.edition)! } : {}),
        features,
      },
      rawValue: raw, confidence: 1,
      fieldHashes: hashFields({ version: raw, releasedAt: releasedAt ?? "", features: features.join("|") }),
      method: "api",
    };
  }
  const raw = meta(input.text, ["product:version", "software:version"]);
  if (!raw) return null;
  return {
    value: {
      kind: "software.version", version: raw,
      releasedAt: text(input.dimensions.releasedAt) ?? null,
      features: [],
    },
    rawValue: raw, confidence: 0.9,
    fieldHashes: hashFields({ version: raw }),
    method: "selector",
  };
}

function hosting(input: { text: string; dimensions: Record<string, string> }): AttributeExtraction | null {
  for (const obj of jsonLdObjects(input.text)) {
    const rawPrice = obj.price ?? obj.lowPrice;
    const minor = amountMinor(rawPrice);
    const currency = text(obj.priceCurrency) ?? text(input.dimensions.currency);
    const provider = text(obj.provider) ?? text(input.dimensions.provider);
    const plan = text(obj.name) ?? text(obj.instance) ?? text(input.dimensions.plan);
    const billingUnit = text(obj.billingDuration) ?? text(obj.billingUnit) ?? text(input.dimensions.billingUnit);
    if (minor === null || !currency || !provider || !plan || !billingUnit) continue;
    const ram = num(obj.memorySizeGb) ?? num(obj.ramGb);
    const storage = num(obj.storageGb);
    return {
      value: {
        kind: "hosting.cost", amountMinor: minor, currency: normalizeCurrency(currency),
        billingUnit: normalizeBillingPeriod(billingUnit), provider, plan,
        ...(text(obj.cpu) ? { cpu: text(obj.cpu)! } : {}),
        ...(ram !== undefined ? { ramGb: ram } : {}),
        ...(storage !== undefined ? { storageGb: storage } : {}),
        ...(text(obj.region) ?? text(input.dimensions.region)
          ? { region: text(obj.region) ?? text(input.dimensions.region)! } : {}),
      },
      rawValue: rawPrice as string | number, confidence: 1,
      fieldHashes: hashFields({ price: rawPrice!, currency, provider, plan, billingUnit }),
      method: "api",
    };
  }
  return null;
}

function feature(input: { text: string; dimensions: Record<string, string> }): AttributeExtraction | null {
  for (const obj of jsonLdObjects(input.text)) {
    const name = text(obj.feature) ?? text(obj.name);
    const plan = text(obj.plan) ?? text(input.dimensions.plan);
    const available = obj.available;
    if (!name || !plan || typeof available !== "boolean") continue;
    const qualifications = Array.isArray(obj.qualifications)
      ? obj.qualifications.filter((q): q is string => typeof q === "string" && q.trim().length > 0)
      : [];
    return {
      value: { kind: "feature.availability", feature: name, plan, available, qualifications },
      rawValue: `${name}|${plan}|${available}`, confidence: 1,
      fieldHashes: hashFields({ feature: name, plan, available, qualifications: qualifications.join("|") }),
      method: "api",
    };
  }
  return null;
}

/** Deterministic extraction from structured markup first; LLM only as fallback. */
export class SchemaAttributeExtractor implements AttributeExtractor {
  constructor(private readonly options: { llm?: LLMProvider; model?: string } = {}) {}

  async extract(input: {
    attribute: string; text: string; url: string; dimensions: Record<string, string>;
  }): Promise<AttributeExtraction> {
    if (!isSupported(input.attribute)) throw new ValidationError(`unsupported attribute: ${input.attribute}`);
    const structured = this.fromStructuredData(input);
    if (structured) return structured;
    if (!this.options.llm) throw new ValidationError("attribute not extracted");
    // LLM fallback is scalar-only: structured domains require explicit markup.
    if (input.attribute === "hosting.cost" || input.attribute === "feature.availability") {
      throw new ValidationError(`structured markup required for ${input.attribute}`);
    }

    const response = await this.options.llm.complete({
      messages: [
        {
          role: "system",
          content: "Return JSON only: {value, rawValue?, confidence, dimensions?}. Use ONLY facts present in the source. Never invent dates, prices or dimensions.",
        },
        {
          role: "user",
          content: JSON.stringify({ attribute: input.attribute, dimensions: input.dimensions, text: input.text.slice(0, 8000) }),
        },
      ],
      model: this.options.model,
      temperature: 0,
      maxTokens: 500,
    });
    const parsed = LLMExtractionSchema.safeParse(JSON.parse(response.text));
    if (!parsed.success) throw new ValidationError("extraction output failed schema validation", parsed.error.issues);
    const data = parsed.data;
    const dimensions = { ...input.dimensions, ...(data.dimensions ?? {}) };
    const rawValue = data.value;
    const value: NormalizedValue = input.attribute === "pricing.amount"
      ? {
        kind: "pricing.amount",
        amountMinor: typeof rawValue === "number" ? Math.round(rawValue * 100) : toMinorUnits(String(rawValue)),
        currency: normalizeCurrency(dimensions.currency ?? "USD"),
        billingPeriod: normalizeBillingPeriod(dimensions.billingPeriod ?? "monthly"),
        plan: dimensions.plan ?? "unknown",
      }
      : { kind: "software.version", version: String(rawValue), releasedAt: null, features: [] };
    return {
      value,
      rawValue: data.rawValue ?? rawValue,
      confidence: data.confidence,
      fieldHashes: hashFields({ value: rawValue, ...dimensions }),
      method: "structured_llm",
    };
  }

  private fromStructuredData(input: {
    attribute: string; text: string; dimensions: Record<string, string>;
  }): AttributeExtraction | null {
    switch (input.attribute) {
      case "pricing.amount": return pricing(input);
      case "software.version": return version(input);
      case "hosting.cost": return hosting(input);
      case "feature.availability": return feature(input);
      default: return null;
    }
  }
}
