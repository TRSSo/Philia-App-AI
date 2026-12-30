import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

export class AiSqliteDb {
  readonly db: DatabaseSync
  readonly dbPath: string
  private closed = false

  constructor(dataDir: string, filename = "philia-ai.sqlite") {
    fs.mkdirSync(dataDir, { recursive: true })
    this.dbPath = path.join(dataDir, filename)
    this.db = new DatabaseSync(this.dbPath)
    this.initPragmasAndSchema()
  }

  private initPragmasAndSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_key TEXT NOT NULL DEFAULT '',
        default_model TEXT NOT NULL,
        models_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        allow_localhost INTEGER NOT NULL DEFAULT 0,
        timeout_ms INTEGER NOT NULL DEFAULT 60000,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS personas (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        temperature REAL NOT NULL DEFAULT 0.7,
        voice_enabled INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_policies (
        group_id TEXT PRIMARY KEY,
        persona_id TEXT,
        trigger_mode TEXT NOT NULL DEFAULT 'mention',
        ambient_enabled INTEGER NOT NULL DEFAULT 0,
        enabled_delegates_json TEXT NOT NULL DEFAULT '["*"]',
        enabled_skills_json TEXT NOT NULL DEFAULT '["*"]',
        rate_limit_per_min INTEGER NOT NULL DEFAULT 15,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS delegates (
        id TEXT PRIMARY KEY,
        app_key TEXT NOT NULL,
        domain TEXT NOT NULL,
        description TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'capability',
        command_template TEXT,
        allowed_capabilities_json TEXT NOT NULL DEFAULT '["*"]',
        required_role TEXT NOT NULL DEFAULT 'member',
        enabled INTEGER NOT NULL DEFAULT 1,
        timeout_ms INTEGER NOT NULL DEFAULT 25000,
        forward_captured_images INTEGER NOT NULL DEFAULT 1,
        inject_captured_images INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        transport TEXT NOT NULL,
        endpoint_or_cmd TEXT NOT NULL,
        args_json TEXT NOT NULL DEFAULT '[]',
        headers_json TEXT NOT NULL DEFAULT '{}',
        required_role TEXT NOT NULL DEFAULT 'member',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_status TEXT NOT NULL DEFAULT 'idle',
        tool_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        body_markdown TEXT NOT NULL,
        allowed_tools_json TEXT NOT NULL DEFAULT '[]',
        min_role TEXT NOT NULL DEFAULT 'member',
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tokenized TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        content_hash TEXT NOT NULL,
        embedding BLOB,
        embedding_fp TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
        tokenized,
        content='knowledge',
        content_rowid='rowid'
      );

      CREATE TRIGGER IF NOT EXISTS knowledge_ai AFTER INSERT ON knowledge BEGIN
        INSERT INTO knowledge_fts(rowid, tokenized) VALUES (new.rowid, new.tokenized);
      END;
      CREATE TRIGGER IF NOT EXISTS knowledge_ad AFTER DELETE ON knowledge BEGIN
        INSERT INTO knowledge_fts(knowledge_fts, rowid, tokenized) VALUES ('delete', old.rowid, old.tokenized);
      END;
      CREATE TRIGGER IF NOT EXISTS knowledge_au AFTER UPDATE ON knowledge BEGIN
        INSERT INTO knowledge_fts(knowledge_fts, rowid, tokenized) VALUES ('delete', old.rowid, old.tokenized);
        INSERT INTO knowledge_fts(rowid, tokenized) VALUES (new.rowid, new.tokenized);
      END;

      CREATE TABLE IF NOT EXISTS memories (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'episodic',
        content TEXT NOT NULL,
        tokenized TEXT NOT NULL,
        source_user_id TEXT,
        source_role TEXT NOT NULL DEFAULT 'member',
        trust_score REAL NOT NULL DEFAULT 0.6,
        evidence_count INTEGER NOT NULL DEFAULT 1,
        authors_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        embedding BLOB,
        embedding_fp TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memories_scope_status ON memories(scope, status, updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        tokenized,
        content='memories',
        content_rowid='rowid'
      );

      CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, tokenized) VALUES (new.rowid, new.tokenized);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, tokenized) VALUES ('delete', old.rowid, old.tokenized);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, tokenized) VALUES ('delete', old.rowid, old.tokenized);
        INSERT INTO memories_fts(rowid, tokenized) VALUES (new.rowid, new.tokenized);
      END;

      CREATE TABLE IF NOT EXISTS media_cache (
        sha256 TEXT PRIMARY KEY,
        local_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_accessed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stickers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        dhash TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL DEFAULT 'global_public',
        tags_json TEXT NOT NULL DEFAULT '[]',
        description TEXT NOT NULL DEFAULT '',
        url_or_path TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        usage_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_stickers_scope_status ON stickers(scope, status);

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        kind TEXT NOT NULL,
        tool_name TEXT NOT NULL DEFAULT '',
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        summary TEXT NOT NULL,
        inline_content TEXT,
        disk_path TEXT,
        encoding TEXT NOT NULL DEFAULT 'utf8',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        notice_id TEXT,
        scope TEXT NOT NULL,
        capability_id TEXT NOT NULL,
        args_json TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        requester_id TEXT NOT NULL,
        required_role TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        resolved_by TEXT,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scene TEXT NOT NULL,
        target_id TEXT NOT NULL,
        creator_id TEXT NOT NULL,
        message TEXT NOT NULL,
        fire_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reminders_pending_fire ON reminders(status, fire_at);
      CREATE INDEX IF NOT EXISTS idx_reminders_creator ON reminders(creator_id, status);

      CREATE TABLE IF NOT EXISTS traces (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        scene TEXT NOT NULL,
        stage TEXT NOT NULL,
        summary TEXT NOT NULL,
        duration_ms INTEGER,
        provider_id TEXT,
        model TEXT,
        token_usage_json TEXT,
        payload_json TEXT
      );
    `)

    const dlgCols = this.db.prepare("PRAGMA table_info(delegates)").all() as Array<{ name: string }>
    const colNames = new Set(dlgCols.map(c => c.name))
    if (!colNames.has("forward_captured_images")) {
      this.db.exec(
        "ALTER TABLE delegates ADD COLUMN forward_captured_images INTEGER NOT NULL DEFAULT 1",
      )
    }
    if (!colNames.has("inject_captured_images")) {
      this.db.exec(
        "ALTER TABLE delegates ADD COLUMN inject_captured_images INTEGER NOT NULL DEFAULT 1",
      )
    }

    this.setMetaIfAbsent("schema_version", "2")
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined
    return row?.value
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value)
  }

  private setMetaIfAbsent(key: string, value: string): void {
    this.db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)").run(key, value)
  }

  getJournalMode(): string {
    const row = this.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string } | undefined
    return (row?.journal_mode ?? "").toLowerCase()
  }

  close(): void {
    if (!this.closed) {
      this.closed = true
      this.db.close()
    }
  }
}
