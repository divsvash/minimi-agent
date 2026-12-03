import { z } from "zod";
import { ValidationError } from "../core/errors.js";
import type { AttributeExtraction, AttributeExtractor, LLMProvider } from "../contracts/ports.js";
import { ids } from "../core/ids.js";
import type { NormalizedValue } from "../contracts/schemas.js";
import { normalizeBillingPeriod, normalizeCurrency, toMinorUnits } from "./normalize.js";

/** Untrusted model output; validated before anything is persisted. */
const LLMExtractionSchema = z.object({
  value: z.union([z.string(), z.number(), z.boolean()]),
  rawValue: z.union([z.string(), z.number(), z.boolean()]).nullable().optional(),
  confidence: z.number().min(0).max(1),
  dimensions: z.record(z.string()).optional(),
});

function typedValue(attribute: string, value: string | number | boolean, dimensions: Record<string, string>): NormalizedValue {
  if (attribute === "pricing.amount") {
    const currency = normalizeCurrency(dimensions.currency ?? "USD");
    const billingPeriod = normalizeBillingPeriod(dimensions.billingPeriod ?? "monthly");
    return {
      kind: "pricing.amount",
      amountMinor: typeof value === "number"
        ? Math.round(value * 100)
        : toMinorUnits(typeof value === "string" ? value : String(value)),
      currency, billingPeriod,
      plan: dimensions.plan ?? "unknown",
      ...(dimensions.edition ? { edition: dimensions.edition } : {}),
      ...(dimensions.region ? { region: dimensions.region } : {}),
    };
  }
  if (attribute === "software.version") {
    return {
      kind: "software.version", version: String(value),
      releasedAt: dimensions.releasedAt ?? null,
      features: [],
    };
  }
  return value;
}

/** Deterministic extraction from structured markup first; LLM only as fallback. */
export class SchemaAttributeExtractor implements AttributeExtractor {
  constructor(private readonly options: { llm?: LLMProvider; model?: string } = {}) {}

  async extract(input: {
    attribute: string; text: string; url: string; dimensions: Record<string, string>;
  }): Promise<AttributeExtraction> {
    const structured = this.fromStructuredData(input);
    if (structured) return structured;
    if (!this.options.llm) throw new ValidationError("attribute not extracted");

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
    const value = typedValue(input.attribute, data.value, dimensions);
    const fieldHashes: Record<string, string> = {};
    for (const [key, field] of Object.entries({ value: data.value, ...dimensions })) {
      fieldHashes[key] = ids.sha256(String(field));
    }
    return {
      value,
      rawValue: data.rawValue ?? data.value,
      confidence: data.confidence,
      fieldHashes,
      method: "structured_llm",
    };
  }

  private fromStructuredData(input: {
    attribute: string; text: string; dimensions: Record<string, string>;
  }): AttributeExtraction | null {
    const blocks = [...input.text.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    for (const block of blocks) {
      try {
        const data = JSON.parse(block[1]!) as Record<string, unknown>;
        const offers = (data.offers ?? data["@graph"]) as Record<string, unknown> | Record<string, unknown>[] | undefined;
        const list = Array.isArray(offers) ? offers : offers ? [offers] : [data];
        for (const offer of list) {
          const price = offer.price ?? offer.lowPrice;
          if (price === undefined) continue;
          const currency = String(offer.priceCurrency ?? input.dimensions.currency ?? "USD");
          const dimensions = { ...input.dimensions, currency };
          const value = typedValue(input.attribute, price as string | number, dimensions);
          return {
            value,
            rawValue: price as string | number,
            confidence: 1,
            fieldHashes: { price: ids.sha256(String(price)), currency: ids.sha256(currency) },
            method: "api",
          };
        }
      } catch { /* malformed JSON-LD is not evidence */ }
    }
    const metaPrice = /<meta[^>]+(?:property|name)=["']product:price:amount["'][^>]+content=["']([^"']+)["']/i.exec(input.text);
    if (metaPrice) {
      const price = metaPrice[1]!;
      const value = typedValue(input.attribute, price, input.dimensions);
      return {
        value, rawValue: price, confidence: 0.9,
        fieldHashes: { price: ids.sha256(price) }, method: "selector",
      };
    }
    return null;
  }
}
