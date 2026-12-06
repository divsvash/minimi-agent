import type { Driver, ManagedTransaction } from "neo4j-driver";
import { newSession } from "../interfaces/neo4j.js";
import type { AnswerStore } from "../contracts/ports.js";
import type { AnswerRecord } from "../contracts/schemas.js";

/** Neo4j append-only answer records: original answers are never rewritten. */
export class Neo4jAnswerStore implements AnswerStore<ManagedTransaction> {
  constructor(private readonly driver: Driver) {}

  private async read<T>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
    const session = newSession(this.driver, "READ");
    try {
      const { records } = await session.run(cypher, params);
      return records.map((r) => r.get(0) as T);
    } finally {
      await session.close();
    }
  }

  async byId(id: string): Promise<AnswerRecord | null> {
    const rows = await this.read<Record<string, unknown>>(
      "MATCH (a:Answer {id:$id}) RETURN properties(a) AS p", { id },
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async byQuestion(question: string): Promise<AnswerRecord[]> {
    const rows = await this.read<Record<string, unknown>>(
      "MATCH (a:Answer {questionKey:$key}) RETURN properties(a) AS p ORDER BY a.answeredAt DESC",
      { key: question.replace(/\s+/g, " ").trim().toLowerCase() },
    );
    return rows.map(toRecord);
  }

  async insert(tx: ManagedTransaction, record: AnswerRecord): Promise<AnswerRecord> {
    const { records } = await tx.run(
      `MERGE (a:Answer {id:$id})
       ON CREATE SET a.question=$question,
                     a.questionKey=$questionKey,
                     a.answeredAt=datetime($answeredAt),
                     a.answerJson=$answerJson,
                     a.evidenceRefsJson=$evidenceRefsJson,
                     a.planHash=$planHash, a.planSource=$planSource,
                     a.asOfValid=$asOfValid, a.asOfTx=$asOfTx
       RETURN properties(a) AS p`,
      {
        id: record.id, question: record.question,
        questionKey: record.question.replace(/\s+/g, " ").trim().toLowerCase(),
        answeredAt: record.answeredAt, answerJson: JSON.stringify(record.answer),
        evidenceRefsJson: JSON.stringify(record.evidenceRefs),
        planHash: record.planHash, planSource: record.planSource,
        asOfValid: record.asOfValid ?? null, asOfTx: record.asOfTx ?? null,
      },
    );
    return toRecord(records[0]!.get("p") as Record<string, unknown>);
  }
}

function toRecord(p: Record<string, unknown>): AnswerRecord {
  const iso = (value: unknown): string => value instanceof Date ? value.toISOString() : String(value);
  return {
    id: String(p.id), question: String(p.question), answeredAt: iso(p.answeredAt),
    answer: JSON.parse(String(p.answerJson)) as AnswerRecord["answer"],
    evidenceRefs: JSON.parse(String(p.evidenceRefsJson)) as string[],
    planHash: String(p.planHash),
    planSource: p.planSource as AnswerRecord["planSource"],
    ...(p.asOfValid == null ? {} : { asOfValid: iso(p.asOfValid) }),
    ...(p.asOfTx == null ? {} : { asOfTx: iso(p.asOfTx) }),
  };
}
