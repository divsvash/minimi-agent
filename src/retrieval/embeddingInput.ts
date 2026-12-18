import type { StatementWrite } from "../contracts/ports.js";
import type { Statement } from "../contracts/schemas.js";

export const STATEMENT_EMBEDDING_INPUT_VERSION = "statement-v1";

/** Deterministic text construction for statement embeddings. */
export function statementEmbeddingInput(statement: StatementWrite["statement"] | Statement): string {
  return [
    statement.predicate,
    Object.values(statement.predicateQualifier ?? {}).join(" "),
    statement.objectValue === undefined ? "" : String(statement.objectValue),
  ].join(" ").trim();
}
