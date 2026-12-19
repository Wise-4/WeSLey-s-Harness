import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { indexSearchText } from "./memory-tokenizer.js";

export class StoreDatabase {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private transactionDepth = 0;

  constructor(readonly dbPath: string) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(action: () => T): T {
    const nested = this.transactionDepth > 0;
    this.db.exec(nested ? "SAVEPOINT store_write" : "BEGIN IMMEDIATE");
    this.transactionDepth++;
    try {
      const result = action();
      this.db.exec(nested ? "RELEASE SAVEPOINT store_write" : "COMMIT");
      return result;
    } catch (error) {
      this.db.exec(nested ? "ROLLBACK TO SAVEPOINT store_write; RELEASE SAVEPOINT store_write" : "ROLLBACK");
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }

  statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  get<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.statement(sql).get(...values) as T | undefined;
  }

  all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.statement(sql).all(...values) as T[];
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string): StatementSync {
    return this.db.prepare(sql);
  }

  registerSearchFunction(): void {
    this.db.function("search_text", { deterministic: true }, (text) => indexSearchText(text as string));
  }
}
