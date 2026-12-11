import type { Episode, EpisodeRole } from "../contracts/schemas.js";
import type { EpisodeStore as EpisodeStorePort } from "../contracts/ports.js";
import { EpisodeStore as Neo4jEpisodeStore, type EpisodeProps } from "./episodeStore.js";

const toEpisode = (p: EpisodeProps): Episode => ({
  id: p.id,
  externalId: p.externalId,
  sessionId: p.sessionId,
  seq: p.seq,
  role: p.role as EpisodeRole,
  text: p.text,
  occurredAt: p.occurredAt.toISOString(),
  precision: p.precision,
  tz: p.tz,
  source: p.source,
  createdAt: p.createdAt.toISOString(),
});

/** Adapt Slice 1's Date-based Neo4j store to the contract's ISO-string port. */
export class Neo4jEpisodePort implements EpisodeStorePort {
  constructor(private readonly store: Neo4jEpisodeStore) {}

  async byId(id: string): Promise<Episode | null> {
    const found = await this.store.byId(id);
    return found ? toEpisode(found) : null;
  }

  async byOccurredRange(from: Date, to: Date, role?: EpisodeRole): Promise<Episode[]> {
    return (await this.store.byOccurredRange(from, to, role)).map(toEpisode);
  }

  async search(text: string): Promise<Episode[]> {
    return (await this.store.search(text)).map(toEpisode);
  }

  async withoutCompletedExtraction(olderThan: Date): Promise<Episode[]> {
    return (await this.store.withoutCompletedExtraction(olderThan)).map(toEpisode);
  }
}
