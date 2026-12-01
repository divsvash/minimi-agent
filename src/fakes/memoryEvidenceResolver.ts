import type { EpisodeStore, EvidenceResolver } from "../contracts/ports.js";
import type { ResolvedEvidence, Statement } from "../contracts/schemas.js";

export class InMemoryEvidenceResolver implements EvidenceResolver {
  constructor(
    private readonly statements: {
      byId(id: string): Promise<Statement | null>;
      evidenceFor(id: string): unknown[];
    },
    private readonly episodes: EpisodeStore,
  ) {}

  async resolve(statementIds: string[]): Promise<ResolvedEvidence[]> {
    const out: ResolvedEvidence[] = [];
    for (const id of statementIds) {
      const statement = await this.statements.byId(id);
      if (!statement) continue;
      for (const evidence of this.statements.evidenceFor(id) as ResolvedEvidence["evidence"][]) {
        const episode = evidence.episodeId ? await this.episodes.byId(evidence.episodeId) : null;
        if (!episode) continue;
        const start = evidence.spanStart;
        const end = evidence.spanEnd;
        const exact = start !== undefined && end !== undefined
          && episode.text.slice(start, end) === evidence.quote;
        out.push({ statementId: id, evidence, episode, exact, quote: evidence.quote ?? "" });
      }
    }
    return out;
  }
}
