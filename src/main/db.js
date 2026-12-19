'use strict';
// Local SQLite store: long-term facts, conversation history (FTS5 searchable),
// activity log, notes, reminders and clipboard history.
const Database = require('better-sqlite3');
const { paths } = require('./paths');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at INTEGER NOT NULL,
  title TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content, content='messages', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
END;

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  tool TEXT,
  args TEXT,
  status TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS activity_ts ON activity(ts);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'reminder',
  done INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  start_at INTEGER NOT NULL,
  repeat TEXT NOT NULL DEFAULT 'none',
  say TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  next_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_next ON events(next_at);

CREATE TABLE IF NOT EXISTS clipboard (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

class Store {
  constructor(file = paths.database()) {
    this.db = new Database(file);
    this.db.exec(SCHEMA);
    this.conversationId = null;
  }

  now() { return Date.now(); }

  // ---------- facts ----------
  listFacts() {
    return this.db.prepare('SELECT * FROM facts ORDER BY updated_at DESC').all();
  }
  addFact(content, category = 'general') {
    const text = String(content).trim();
    if (!text) throw new Error('Empty fact');
    const dupe = this.db.prepare('SELECT id FROM facts WHERE lower(content) = lower(?)').get(text);
    if (dupe) return dupe.id;
    const t = this.now();
    return this.db.prepare('INSERT INTO facts (content, category, created_at, updated_at) VALUES (?,?,?,?)')
      .run(text, category, t, t).lastInsertRowid;
  }
  updateFact(id, content, category) {
    this.db.prepare('UPDATE facts SET content = ?, category = COALESCE(?, category), updated_at = ? WHERE id = ?')
      .run(String(content).trim(), category || null, this.now(), id);
  }
  deleteFact(id) {
    return this.db.prepare('DELETE FROM facts WHERE id = ?').run(id).changes;
  }
  searchFacts(query) {
    const words = String(query).toLowerCase().split(/\W+/).filter((w) => w.length > 2);
    if (!words.length) return this.listFacts().slice(0, 20);
    return this.listFacts().filter((f) => words.some((w) => f.content.toLowerCase().includes(w)));
  }

  // ---------- conversations ----------
  startConversation() {
    this.conversationId = this.db.prepare('INSERT INTO conversations (started_at) VALUES (?)').run(this.now()).lastInsertRowid;
    return this.conversationId;
  }
  addMessage(role, content) {
    if (!this.conversationId) this.startConversation();
    const text = String(content || '').slice(0, 20000);
    if (!text) return;
    this.db.prepare('INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?,?,?,?)')
      .run(this.conversationId, role, text, this.now());
    const conv = this.db.prepare('SELECT title FROM conversations WHERE id = ?').get(this.conversationId);
    if (conv && !conv.title && role === 'user') {
      this.db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(text.slice(0, 80), this.conversationId);
    }
  }
  recentMessages(limit = 12) {
    // Includes the tail of the previous session so JARVIS has continuity after restarts.
    return this.db.prepare('SELECT role, content, created_at FROM messages ORDER BY id DESC LIMIT ?')
      .all(limit).reverse();
  }
  searchMessages(query, limit = 10) {
    const q = String(query).replace(/["*^:()]/g, ' ').split(/\s+/).filter(Boolean).map((w) => `"${w}"`).join(' OR ');
    if (!q) return [];
    try {
      return this.db.prepare(`
        SELECT m.role, m.content, m.created_at FROM messages_fts f
        JOIN messages m ON m.id = f.rowid
        WHERE messages_fts MATCH ? ORDER BY rank LIMIT ?`).all(q, limit);
    } catch {
      return [];
    }
  }
  listConversations(limit = 100) {
    return this.db.prepare(`
      SELECT c.id, c.started_at, c.title, COUNT(m.id) AS messages
      FROM conversations c LEFT JOIN messages m ON m.conversation_id = c.id
      GROUP BY c.id HAVING messages > 0 ORDER BY c.id DESC LIMIT ?`).all(limit);
  }
  conversationMessages(id) {
    return this.db.prepare('SELECT role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY id').all(id);
  }
  deleteConversation(id) {
    return this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id).changes;
  }

  // ---------- activity ----------
  logActivity(entry) {
    const info = this.db.prepare('INSERT INTO activity (ts, kind, tool, args, status, detail) VALUES (?,?,?,?,?,?)')
      .run(entry.ts || this.now(), entry.kind, entry.tool || null,
        entry.args ? JSON.stringify(entry.args).slice(0, 4000) : null,
        entry.status || null, entry.detail ? String(entry.detail).slice(0, 4000) : null);
    return info.lastInsertRowid;
  }
  updateActivity(id, status, detail) {
    this.db.prepare('UPDATE activity SET status = ?, detail = ? WHERE id = ?')
      .run(status, detail ? String(detail).slice(0, 4000) : null, id);
  }
  listActivity(limit = 300) {
    return this.db.prepare('SELECT * FROM activity ORDER BY id DESC LIMIT ?').all(limit);
  }

  // ---------- notes ----------
  addNote(content) {
    return this.db.prepare('INSERT INTO notes (content, created_at) VALUES (?,?)').run(String(content), this.now()).lastInsertRowid;
  }
  listNotes() { return this.db.prepare('SELECT * FROM notes ORDER BY id DESC').all(); }
  deleteNote(id) { return this.db.prepare('DELETE FROM notes WHERE id = ?').run(id).changes; }

  // ---------- reminders / timers ----------
  addReminder(text, dueAt, kind = 'reminder') {
    return this.db.prepare('INSERT INTO reminders (text, due_at, kind) VALUES (?,?,?)').run(text, dueAt, kind).lastInsertRowid;
  }
  pendingReminders() { return this.db.prepare('SELECT * FROM reminders WHERE done = 0 ORDER BY due_at').all(); }
  dueReminders(now = this.now()) {
    return this.db.prepare('SELECT * FROM reminders WHERE done = 0 AND due_at <= ?').all(now);
  }
  completeReminder(id) { this.db.prepare('UPDATE reminders SET done = 1 WHERE id = ?').run(id); }
  cancelReminder(id) { return this.db.prepare('DELETE FROM reminders WHERE id = ? AND done = 0').run(id).changes; }

  // ---------- calendar
  listEvents(from = 0, to = 8.64e15) {
    return this.db.prepare('SELECT * FROM events WHERE (next_at BETWEEN ? AND ?) OR (repeat != \'none\' AND next_at <= ?) ORDER BY next_at').all(from, to, to);
  }
  allEvents() { return this.db.prepare('SELECT * FROM events ORDER BY next_at').all(); }
  getEvent(id) { return this.db.prepare('SELECT * FROM events WHERE id = ?').get(id); }
  addEvent({ title, startAt, repeat = 'none', say = '', action = '', createdBy = 'user' }) {
    return this.db.prepare('INSERT INTO events (title, start_at, repeat, say, action, next_at, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(title, startAt, repeat, say, action, startAt, createdBy, this.now()).lastInsertRowid;
  }
  updateEvent(id, { title, startAt, repeat = 'none', say = '', action = '' }) {
    return this.db.prepare('UPDATE events SET title = ?, start_at = ?, repeat = ?, say = ?, action = ?, next_at = ? WHERE id = ?')
      .run(title, startAt, repeat, say, action, startAt, id).changes;
  }
  dueEvents(now = this.now()) { return this.db.prepare('SELECT * FROM events WHERE next_at <= ? AND next_at > 0').all(now); }
  setEventNext(id, nextAt) { this.db.prepare('UPDATE events SET next_at = ? WHERE id = ?').run(nextAt, id); }
  deleteEvent(id) { return this.db.prepare('DELETE FROM events WHERE id = ?').run(id).changes; }

  // ---------- clipboard ----------
  addClipboard(content, max = 100) {
    const last = this.db.prepare('SELECT content FROM clipboard ORDER BY id DESC LIMIT 1').get();
    if (last && last.content === content) return;
    this.db.prepare('INSERT INTO clipboard (content, created_at) VALUES (?,?)').run(content, this.now());
    this.db.prepare('DELETE FROM clipboard WHERE id NOT IN (SELECT id FROM clipboard ORDER BY id DESC LIMIT ?)').run(max);
  }
  listClipboard(limit = 20) { return this.db.prepare('SELECT * FROM clipboard ORDER BY id DESC LIMIT ?').all(limit); }
  clearClipboard() { this.db.prepare('DELETE FROM clipboard').run(); }

  // ---------- export / wipe ----------
  exportMemory() {
    return {
      exportedAt: new Date().toISOString(),
      facts: this.listFacts(),
      conversations: this.listConversations(10000).map((c) => ({ ...c, messages: this.conversationMessages(c.id) })),
      notes: this.listNotes(),
      reminders: this.pendingReminders(),
    };
  }
  wipeMemory() {
    const tx = this.db.transaction(() => {
      this.db.exec(`DELETE FROM facts; DELETE FROM messages; DELETE FROM conversations;
        DELETE FROM notes; DELETE FROM clipboard; INSERT INTO messages_fts(messages_fts) VALUES('rebuild');`);
    });
    tx();
    this.conversationId = null;
  }

  close() { try { this.db.close(); } catch { /* ignore */ } }
}

module.exports = { Store };
