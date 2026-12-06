import { ConflictError } from "../core/errors.js";
import type { AnswerStore } from "../contracts/ports.js";
import type { AnswerRecord } from "../contracts/schemas.js";
import { isMemoryTransaction, type Snapshottable } from "./memoryTransaction.js";

const normalize = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/** Offline twin: append-only answer records with fence staging. */
export class InMemoryAnswerStore implements AnswerStore<object>, Snapshottable {
  private readonly stateValue = new Map<string, AnswerRecord>();

  private state(tx: object): Map<string, AnswerRecord> {
    return isMemoryTransaction(tx) ? tx.workingCopy<Map<string, AnswerRecord>>(this) : this.stateValue;
  }

  snapshot(): Map<string, AnswerRecord> {
    return new Map([...this.stateValue].map(([id, record]) => [id, structuredClone(record)]));
  }

  restore(snapshot: unknown): void {
    const next = snapshot as Map<string, AnswerRecord>;
    this.stateValue.clear();
    for (const [id, record] of next) this.stateValue.set(id, structuredClone(record));
  }

  async byId(id: string): Promise<AnswerRecord | null> {
    const found = this.stateValue.get(id);
    return found ? structuredClone(found) : null;
  }

  async byQuestion(question: string): Promise<AnswerRecord[]> {
    return [...this.stateValue.values()]
      .filter((r) => normalize(r.question) === normalize(question))
      .sort((a, b) => b.answeredAt.localeCompare(a.answeredAt))
      .map((r) => structuredClone(r));
  }

  async insert(tx: object, record: AnswerRecord): Promise<AnswerRecord> {
    const state = this.state(tx);
    const prior = state.get(record.id);
    if (prior) {
      if (JSON.stringify(prior) !== JSON.stringify(record)) {
        throw new ConflictError(`answer ${record.id} is immutable and already exists with different content`);
      }
      return structuredClone(prior);
    }
    state.set(record.id, structuredClone(record));
    return structuredClone(record);
  }
}
