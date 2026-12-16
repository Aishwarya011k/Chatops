"use strict";

const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

function createStore(databasePath = process.env.AUDIT_DB_PATH) {
  const resolvedPath = databasePath || path.join(process.cwd(), "data", "chatops.sqlite");
  if (resolvedPath !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(resolvedPath)), { recursive: true });

  const database = new Database(resolvedPath);
  database.pragma("journal_mode = WAL");
  database.pragma("busy_timeout = 5000");
  database.exec(`
    CREATE TABLE IF NOT EXISTS decisions (
      card_key TEXT PRIMARY KEY,
      record_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_json TEXT NOT NULL
    );
  `);

  const getDecision = database.prepare("SELECT record_json FROM decisions WHERE card_key = ?");
  const insertDecision = database.prepare("INSERT INTO decisions (card_key, record_json) VALUES (?, ?)");
  const updateDecision = database.prepare("UPDATE decisions SET record_json = ? WHERE card_key = ?");
  const insertAudit = database.prepare("INSERT INTO audit_events (record_json) VALUES (?)");
  const selectAudit = database.prepare(
    "SELECT record_json FROM audit_events ORDER BY id DESC LIMIT ?",
  );
  const claimTransaction = database.transaction((key, record) => {
    const existing = getDecision.get(key);
    if (existing) return { claimed: false, decision: JSON.parse(existing.record_json) };
    insertDecision.run(key, JSON.stringify(record));
    return { claimed: true, decision: record };
  });

  return {
    claimDecision(key, record) {
      return claimTransaction(key, record);
    },
    finishDecision(key, result) {
      const current = getDecision.get(key);
      if (!current) throw new Error("Decision lock does not exist.");
      const record = JSON.parse(current.record_json);
      record.result = result;
      record.updated_at = new Date().toISOString();
      updateDecision.run(JSON.stringify(record), key);
      return record;
    },
    addAudit(record) {
      insertAudit.run(JSON.stringify(record));
    },
    latestAudit(limit = 10) {
      return selectAudit.all(Math.min(Math.max(Number(limit) || 10, 1), 100))
        .map((row) => JSON.parse(row.record_json));
    },
    close() {
      database.close();
    },
  };
}

module.exports = { createStore };