// Stands in for @tauri-apps/plugin-sql: the queries run on the server, against
// this user's own database.

import { invoke } from "./core";

export default class Database {
  private constructor(private readonly db: string) {}

  static async load(db: string): Promise<Database> {
    return new Database(await invoke<string>("plugin:sql|load", { db }));
  }

  async execute(query: string, values: unknown[] = []) {
    const [rowsAffected, lastInsertId] = await invoke<[number, number]>("plugin:sql|execute", {
      db: this.db,
      query,
      values,
    });
    return { rowsAffected, lastInsertId };
  }

  select<T>(query: string, values: unknown[] = []): Promise<T> {
    return invoke<T>("plugin:sql|select", { db: this.db, query, values });
  }
}
