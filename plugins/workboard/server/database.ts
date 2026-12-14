import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { isAbsolute, join } from "node:path"

// Every version is immutable. A change sequence is both a reconnect cursor and
// a consistent read boundary for subsequent pages and idempotent retries.
const migrations = [
  `CREATE TABLE issues (
     id TEXT PRIMARY KEY,
     worktreeId TEXT,
     anchor TEXT CHECK(anchor IS NULL OR worktreeId IS NOT NULL),
     excerptSha256 TEXT CHECK((anchor IS NULL) = (excerptSha256 IS NULL))
   ) STRICT;
   CREATE INDEX review ON issues(worktreeId);
   CREATE TABLE changes (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     issueId TEXT NOT NULL REFERENCES issues(id),
     version INTEGER NOT NULL,
     requestId TEXT NOT NULL UNIQUE,
     fingerprint TEXT NOT NULL,
     createdAt INTEGER NOT NULL,
     author TEXT NOT NULL,
     status TEXT CHECK(status IN ('open', 'resolved')),
     messageId TEXT UNIQUE,
     body TEXT,
     CHECK((messageId IS NULL) = (body IS NULL)),
     CHECK(status IS NOT NULL OR body IS NOT NULL),
     UNIQUE(issueId, version)
   ) STRICT;
   CREATE INDEX timeline ON changes(issueId, seq);
   CREATE INDEX transitions ON changes(issueId, seq) WHERE status IS NOT NULL;
   CREATE VIRTUAL TABLE search USING fts5(body, content='changes', content_rowid='seq');
   CREATE TRIGGER index_message AFTER INSERT ON changes WHEN NEW.body IS NOT NULL BEGIN
     INSERT INTO search(rowid, body) VALUES(NEW.seq, NEW.body);
   END;`,
  `CREATE TABLE links (
     ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
     worktreeId TEXT NOT NULL,
     server TEXT NOT NULL,
     sessionId TEXT NOT NULL,
     UNIQUE(worktreeId, server, sessionId)
   ) STRICT;
   CREATE TABLE linkRequests (
     requestId TEXT PRIMARY KEY,
     operation TEXT NOT NULL
   ) STRICT;
   CREATE TABLE deliveries (
     messageId TEXT PRIMARY KEY REFERENCES changes(messageId),
     server TEXT NOT NULL,
     sessionId TEXT NOT NULL,
     promptId TEXT UNIQUE NOT NULL,
     text TEXT NOT NULL,
     state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','failed','unknown')),
     updatedAt INTEGER NOT NULL,
     attempt TEXT,
     error TEXT
   ) STRICT;
   CREATE INDEX leases ON deliveries(updatedAt) WHERE state = 'sending';
   CREATE TABLE attempts (
     requestId TEXT PRIMARY KEY,
     messageId TEXT NOT NULL REFERENCES deliveries(messageId),
     won INTEGER NOT NULL,
     result TEXT
   ) STRICT;
   CREATE TABLE invalidations (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     worktreeId TEXT,
     messageId TEXT REFERENCES deliveries(messageId),
     CHECK((worktreeId IS NULL) != (messageId IS NULL))
   ) STRICT;
   CREATE TRIGGER linked AFTER INSERT ON links BEGIN
     INSERT INTO invalidations(worktreeId) VALUES(NEW.worktreeId);
   END;
   CREATE TRIGGER unlinked AFTER DELETE ON links BEGIN
     INSERT INTO invalidations(worktreeId) VALUES(OLD.worktreeId);
   END;
   CREATE TRIGGER queued AFTER INSERT ON deliveries BEGIN
     INSERT INTO invalidations(messageId) VALUES(NEW.messageId);
   END;
    CREATE TRIGGER delivered AFTER UPDATE ON deliveries BEGIN
      INSERT INTO invalidations(messageId) VALUES(NEW.messageId);
    END;`,
  // The old rows have no lifecycle evidence. Preserve the independent delivery journal.
  `DROP TABLE linkRequests;
   DROP TRIGGER linked;
   DROP TRIGGER unlinked;
   ALTER TABLE links RENAME TO legacyLinks;
   DELETE FROM invalidations WHERE worktreeId IS NOT NULL;
   CREATE TABLE observations (
     ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
     firstSeen INTEGER NOT NULL,
     worktreeId TEXT NOT NULL,
     server TEXT NOT NULL,
     sessionId TEXT NOT NULL,
     UNIQUE(worktreeId, server, sessionId)
   ) STRICT;
   CREATE INDEX observed_order ON observations(worktreeId, firstSeen, ordinal);
   CREATE TRIGGER observed AFTER INSERT ON observations BEGIN
     INSERT INTO invalidations(worktreeId) VALUES(NEW.worktreeId);
   END;
   CREATE TRIGGER earlier AFTER UPDATE OF firstSeen ON observations BEGIN
     INSERT INTO invalidations(worktreeId) VALUES(NEW.worktreeId);
   END;`,
  `CREATE TABLE attachments (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
     sha256 TEXT NOT NULL
   ) STRICT;
   CREATE TABLE messageAttachments (
     messageId TEXT NOT NULL REFERENCES changes(messageId),
     ordinal INTEGER NOT NULL,
     attachmentId TEXT NOT NULL REFERENCES attachments(id),
     PRIMARY KEY(messageId, ordinal), UNIQUE(messageId, attachmentId)
   ) STRICT;`,
  `CREATE TABLE visits (
     server TEXT NOT NULL, sessionId TEXT NOT NULL, eventKey TEXT NOT NULL,
     firstSeen INTEGER NOT NULL, providerId TEXT NOT NULL, repositoryId TEXT NOT NULL,
     nativeWorktreeId TEXT NOT NULL, worktreeId TEXT NOT NULL,
     PRIMARY KEY(server, sessionId, eventKey)
   ) STRICT;`,
  `CREATE TABLE worktrees (
     id TEXT PRIMARY KEY, providerId TEXT NOT NULL, repositoryId TEXT NOT NULL, nativeWorktreeId TEXT NOT NULL,
     metadata TEXT NOT NULL, firstSeenAt INTEGER NOT NULL, lastSeenAt INTEGER NOT NULL,
     UNIQUE(providerId,repositoryId,nativeWorktreeId)
   ) STRICT;
   CREATE TABLE snapshots (
     issueId TEXT PRIMARY KEY REFERENCES issues(id), capturedContext TEXT NOT NULL,
     fingerprint TEXT NOT NULL, contentHash TEXT NOT NULL, createdAt INTEGER NOT NULL
   ) STRICT;
   ALTER TABLE changes ADD COLUMN parts TEXT;`,
  `CREATE TABLE pendingVisits (
     sessionId TEXT NOT NULL, eventKey TEXT NOT NULL, directory TEXT NOT NULL, identity TEXT NOT NULL,
     firstSeen INTEGER NOT NULL, PRIMARY KEY(sessionId, eventKey)
   ) STRICT;`,
  `CREATE TABLE comparisonOwners (token TEXT PRIMARY KEY, binding TEXT) STRICT;`,
  `CREATE TABLE remaps (
     seq INTEGER PRIMARY KEY, issueId TEXT NOT NULL REFERENCES issues(id), version INTEGER NOT NULL
   ) STRICT;
   CREATE VIEW watermark AS SELECT max(coalesce((SELECT max(seq) FROM changes), 0),
     coalesce((SELECT max(seq) FROM remaps), 0)) AS seq;
   CREATE TRIGGER remapped AFTER UPDATE OF worktreeId ON issues WHEN OLD.worktreeId IS NOT NEW.worktreeId BEGIN
     INSERT INTO remaps SELECT seq + 1, NEW.id, (SELECT max(version) FROM changes WHERE issueId = NEW.id) FROM watermark;
     INSERT INTO invalidations(worktreeId) VALUES (OLD.worktreeId), (NEW.worktreeId);
   END;
   CREATE TRIGGER detached AFTER DELETE ON observations BEGIN
     INSERT INTO invalidations(worktreeId) VALUES (OLD.worktreeId);
   END;
   CREATE INDEX visit_identity ON visits(providerId, repositoryId, nativeWorktreeId);`,
]

export function openDatabase(directory: string) {
  if (!isAbsolute(directory)) throw new Error("Workboard requires an absolute Rune plugin data directory")
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new Database(join(directory, "workboard.sqlite3"), { create: true, strict: true })
  try {
    db.run("PRAGMA busy_timeout = 5000")
    db.run("PRAGMA foreign_keys = ON")
    // Switching the journal on simultaneous first opens can return BUSY
    // immediately, even when busy_timeout is set.
    const deadline = Date.now() + 5000
    while (true) {
      try {
        const row = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get()
        if (row?.journal_mode !== "wal") throw new Error("Workboard requires SQLite WAL support")
        break
      } catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_BUSY" || Date.now() >= deadline) throw error
        Bun.sleepSync(20)
      }
    }
    db.transaction(() => {
      const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version
      if (version > migrations.length) throw new Error("Workboard database requires a newer plugin")
      for (let i = version; i < migrations.length; i++) {
        db.exec(migrations[i])
        db.run(`PRAGMA user_version = ${i + 1}`)
      }
    }).immediate()
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
