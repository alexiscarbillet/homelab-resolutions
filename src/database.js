import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function defaultDatabasePath() {
  return process.env.DB_PATH || join(process.cwd(), "data", "resolutions.sqlite");
}

// The two people of the household. PEOPLE in the environment links their certificates to them.
export const PEOPLE = ["user1", "user2"];

export function createDatabase(dbPath = defaultDatabasePath()) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    -- The names shown for user1 and user2, chosen in the app (no real names in the code).
    CREATE TABLE IF NOT EXISTS people (
      id TEXT PRIMARY KEY CHECK (id IN ('user1', 'user2')),
      name TEXT NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO people (id, name) VALUES ('user1', 'User 1'), ('user2', 'User 2');

    -- One resolution of one person for one year. With a target, it is tracked by counting
    -- (target times, in unit, during the year); without one, it is simply achieved or not.
    CREATE TABLE IF NOT EXISTS objectives (
      id TEXT PRIMARY KEY,
      person TEXT NOT NULL CHECK (person IN ('user1', 'user2')),
      year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
      title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
      notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
      target INTEGER CHECK (target IS NULL OR target BETWEEN 1 AND 100000),
      unit TEXT NOT NULL DEFAULT '' CHECK (length(unit) <= 30),
      achieved_at TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    -- What was done towards a counted resolution: amount times, on a day.
    CREATE TABLE IF NOT EXISTS progress (
      id TEXT PRIMARY KEY,
      objective_id TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
      amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND 10000),
      done_on TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS objectives_year_idx ON objectives(year, person, position);
    CREATE INDEX IF NOT EXISTS progress_objective_idx ON progress(objective_id, done_on);
  `);
  return database;
}

export function listPeople(database) {
  return database.prepare("SELECT id, name FROM people ORDER BY id").all();
}

export function renamePerson(database, id, name) {
  database.prepare("UPDATE people SET name = ? WHERE id = ?").run(name, id);
}
