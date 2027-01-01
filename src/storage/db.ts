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

  private ensureColumns(table: string, cols: Array<{ name: string; ddl: string }>): void {
    const existingRows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string
    }>
    const existing = new Set(existingRows.map(r => r.name))
    for (const col of cols) {
      if (!existing.has(col.name)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.ddl}`)
      }
    }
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
        tagline TEXT NOT NULL DEFAULT '',
        identity_json TEXT NOT NULL DEFAULT '{}',
        voice_json TEXT NOT NULL DEFAULT '{}',
        examples_json TEXT NOT NULL DEFAULT '[]',
        register_json TEXT NOT NULL DEFAULT '{}',
        aliases_json TEXT NOT NULL DEFAULT '[]',
        interest_tags_json TEXT NOT NULL DEFAULT '[]',
        compiled_hash TEXT NOT NULL DEFAULT '',
        is_builtin INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS persona_bindings (
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        persona_id TEXT NOT NULL,
        updated_by TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope_type, scope_id)
      );

      CREATE TABLE IF NOT EXISTS group_policies (
        group_id TEXT PRIMARY KEY,
        persona_id TEXT,
        trigger_mode TEXT NOT NULL DEFAULT 'mention',
        ambient_enabled INTEGER NOT NULL DEFAULT 0,
        group_style TEXT NOT NULL DEFAULT 'natural_peer',
        show_profile_in_group INTEGER NOT NULL DEFAULT 0,
        sticker_learning_enabled INTEGER NOT NULL DEFAULT 0,
        slang_mining_enabled INTEGER NOT NULL DEFAULT 1,
        poke_enabled INTEGER NOT NULL DEFAULT 1,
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
        slot_key TEXT,
        subject_user_id TEXT,
        source_message_id TEXT,
        importance REAL NOT NULL DEFAULT 0.55,
        superseded_by TEXT,
        expires_at INTEGER,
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

      CREATE TABLE IF NOT EXISTS user_profiles (
        scope TEXT NOT NULL,
        user_id TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        summary_text TEXT NOT NULL DEFAULT '',
        traits_json TEXT NOT NULL DEFAULT '[]',
        preferences_json TEXT NOT NULL DEFAULT '[]',
        topics_json TEXT NOT NULL DEFAULT '[]',
        source_memory_count INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, user_id)
      );

      CREATE TABLE IF NOT EXISTS memory_extract_queue (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scene TEXT NOT NULL,
        group_id TEXT,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL DEFAULT '',
        user_role TEXT NOT NULL DEFAULT 'member',
        message_id TEXT NOT NULL DEFAULT '',
        user_text TEXT NOT NULL,
        assistant_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mem_extract_scope_status ON memory_extract_queue(scope, user_id, status, created_at ASC);

      CREATE TABLE IF NOT EXISTS user_relationships (
        scope TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL DEFAULT '',
        affinity REAL NOT NULL DEFAULT 15.0,
        stage TEXT NOT NULL DEFAULT 'stranger',
        daily_delta REAL NOT NULL DEFAULT 0.0,
        daily_bucket TEXT NOT NULL DEFAULT '',
        interaction_count INTEGER NOT NULL DEFAULT 0,
        interaction_days INTEGER NOT NULL DEFAULT 0,
        last_day_bucket TEXT NOT NULL DEFAULT '',
        last_interaction_at INTEGER NOT NULL DEFAULT 0,
        custom_nickname TEXT NOT NULL DEFAULT '',
        impression_tags_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, user_id)
      );

      CREATE TABLE IF NOT EXISTS relationship_events (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        user_id TEXT NOT NULL,
        delta REAL NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rel_events_user ON relationship_events(scope, user_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS bot_mood_state (
        scope TEXT PRIMARY KEY,
        mood TEXT NOT NULL DEFAULT 'calm',
        social_battery REAL NOT NULL DEFAULT 85.0,
        recent_spam_score REAL NOT NULL DEFAULT 0.0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        role TEXT NOT NULL,
        sender_id TEXT,
        sender_name TEXT,
        message_id TEXT,
        content TEXT NOT NULL,
        tool_summary TEXT,
        token_estimate INTEGER NOT NULL DEFAULT 0,
        compacted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_messages_lookup ON session_messages(session_key, compacted, id ASC);

      CREATE TABLE IF NOT EXISTS session_summaries (
        session_key TEXT PRIMARY KEY,
        summary_text TEXT NOT NULL DEFAULT '',
        covered_until_id INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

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

      CREATE TABLE IF NOT EXISTS sticker_candidates (
        scope TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        dhash TEXT NOT NULL DEFAULT '',
        mime_type TEXT NOT NULL DEFAULT 'image/png',
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        seen_count INTEGER NOT NULL DEFAULT 1,
        senders_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'observing',
        caption TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, sha256)
      );

      CREATE TABLE IF NOT EXISTS group_message_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL DEFAULT '',
        is_bot INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_group_message_log_gid_ts ON group_message_log(group_id, ts DESC, id DESC);

      CREATE TABLE IF NOT EXISTS group_slang_candidates (
        group_id TEXT NOT NULL,
        phrase TEXT NOT NULL,
        meaning TEXT NOT NULL DEFAULT '',
        authors_json TEXT NOT NULL DEFAULT '[]',
        message_ids_json TEXT NOT NULL DEFAULT '[]',
        occurrences INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'staged',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (group_id, phrase)
      );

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
        recurrence TEXT NOT NULL DEFAULT '',
        persona_voiced INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reminders_pending_fire ON reminders(status, fire_at);
      CREATE INDEX IF NOT EXISTS idx_reminders_creator ON reminders(creator_id, status);

      CREATE TABLE IF NOT EXISTS proactive_prefs (
        scope TEXT NOT NULL,
        user_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        quiet_start_hour INTEGER NOT NULL DEFAULT 23,
        quiet_end_hour INTEGER NOT NULL DEFAULT 8,
        last_proactive_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, user_id)
      );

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

    this.ensureColumns("delegates", [
      { name: "forward_captured_images", ddl: "INTEGER NOT NULL DEFAULT 1" },
      { name: "inject_captured_images", ddl: "INTEGER NOT NULL DEFAULT 1" },
    ])

    this.ensureColumns("personas", [
      { name: "tagline", ddl: "TEXT NOT NULL DEFAULT ''" },
      { name: "identity_json", ddl: "TEXT NOT NULL DEFAULT '{}'" },
      { name: "voice_json", ddl: "TEXT NOT NULL DEFAULT '{}'" },
      { name: "examples_json", ddl: "TEXT NOT NULL DEFAULT '[]'" },
      { name: "register_json", ddl: "TEXT NOT NULL DEFAULT '{}'" },
      { name: "aliases_json", ddl: "TEXT NOT NULL DEFAULT '[]'" },
      { name: "interest_tags_json", ddl: "TEXT NOT NULL DEFAULT '[]'" },
      { name: "compiled_hash", ddl: "TEXT NOT NULL DEFAULT ''" },
      { name: "is_builtin", ddl: "INTEGER NOT NULL DEFAULT 0" },
    ])

    this.ensureColumns("group_policies", [
      { name: "group_style", ddl: "TEXT NOT NULL DEFAULT 'natural_peer'" },
      { name: "show_profile_in_group", ddl: "INTEGER NOT NULL DEFAULT 0" },
      { name: "sticker_learning_enabled", ddl: "INTEGER NOT NULL DEFAULT 0" },
      { name: "slang_mining_enabled", ddl: "INTEGER NOT NULL DEFAULT 1" },
      { name: "poke_enabled", ddl: "INTEGER NOT NULL DEFAULT 1" },
    ])

    this.ensureColumns("memories", [
      { name: "slot_key", ddl: "TEXT" },
      { name: "subject_user_id", ddl: "TEXT" },
      { name: "source_message_id", ddl: "TEXT" },
      { name: "importance", ddl: "REAL NOT NULL DEFAULT 0.55" },
      { name: "superseded_by", ddl: "TEXT" },
      { name: "expires_at", ddl: "INTEGER" },
    ])
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_memories_slot ON memories(scope, subject_user_id, slot_key, status)",
    )

    this.ensureColumns("reminders", [
      { name: "recurrence", ddl: "TEXT NOT NULL DEFAULT ''" },
      { name: "persona_voiced", ddl: "INTEGER NOT NULL DEFAULT 1" },
    ])

    this.setMeta("schema_version", "3")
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
