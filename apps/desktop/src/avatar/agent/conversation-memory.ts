/**
 * ConversationMemory —— VOID 的短期对话记忆（多轮上下文）
 *
 * 此前 JsonLlmBrain 每次只把"本句话"发给 LLM，VOID 记不住上一句说了什么。
 * 本模块保存最近若干轮 user/assistant 对话，供 LLM 作为上下文；
 * 可注入存储（默认 localStorage），重启后仍记得最近的聊天。
 *
 * 只存纯文本，不存 intent/emotion（那些是一次性身体指令，不属于"记忆"）。
 *
 * 存储分两层（需求 1a）：
 *  - Tauri 桌面环境：SQLite 全量落盘（@tauri-apps/plugin-sql），首启从 localStorage 迁移；
 *  - 浏览器 / Web 环境：退回 localStorage 同步存储（保持原行为）；
 *  - 非浏览器（测试 / SSR）：纯内存兜底，不持久化。
 * 无论哪层，加载完之前 App 不回第一句话（启动自举 await init）。
 */

export type ConversationRole = "user" | "assistant";

export interface ConversationTurn {
  readonly role: ConversationRole;
  readonly text: string;
  readonly at: number;
}

/** 同步存储（浏览器 / localStorage / 测试桩）。 */
export interface ConversationStorage {
  load(): ConversationTurn[] | null;
  save(turns: readonly ConversationTurn[]): void;
  clear?(): void;
}

/**
 * 异步存储（Tauri SQLite）。构造时不必可读，需经 init() 全量加载。
 * 与同步 ConversationStorage 互斥——ConversationMemory 按是否含 init/saveAll 区分。
 */
export interface ConversationStorageAsync {
  readonly isAsync: true;
  /** 全量加载（并可选地执行首启迁移），返回已落盘的对话轮次。 */
  init(): Promise<ConversationTurn[]>;
  /** 全量落盘（覆盖写，turns 量小成本可忽略）。 */
  saveAll(turns: readonly ConversationTurn[]): Promise<void>;
  /** 清空。 */
  clear(): Promise<void>;
}

export interface ConversationMemoryOptions {
  /** 最多保留多少条消息（user+assistant 各算一条），默认 40 */
  readonly maxStored?: number;
  /** 发给 LLM 的上下文条数，默认 12（约 6 轮） */
  readonly contextSize?: number;
  /** 单条消息最大长度（防止超长粘贴撑爆上下文），默认 400 */
  readonly maxTextLength?: number;
  readonly storage?: ConversationStorage | ConversationStorageAsync | null;
}

const STORAGE_KEY = "avataros:conversation:v1";

export class ConversationMemory {
  private turns: ConversationTurn[] = [];
  private readonly maxStored: number;
  private readonly contextSize: number;
  private readonly maxTextLength: number;
  private readonly storage: ConversationStorage | ConversationStorageAsync | null;

  constructor(options: ConversationMemoryOptions = {}) {
    this.maxStored = Math.max(2, options.maxStored ?? 40);
    this.contextSize = Math.max(0, options.contextSize ?? 12);
    this.maxTextLength = Math.max(20, options.maxTextLength ?? 400);
    this.storage = options.storage ?? null;

    // 同步存储：构造时即可加载（浏览器 / 测试 / 内存桩）。
    // 异步存储（Tauri SQLite）：构造时无法读取，留给 init() 异步加载。
    const loaded = safeLoadSync(this.storage);
    if (loaded) {
      this.turns = loaded.filter(isValidTurn).slice(-this.maxStored);
    }
  }

  /**
   * 启动自举：确保存储层完全加载后再回第一句话。
   * 同步存储已在构造时载入 → 此处立即 resolve；
   * 异步存储 → await 全量加载（含首启 localStorage 迁移）。
   */
  async init(): Promise<void> {
    const s = this.storage;
    if (s && isAsyncStorage(s)) {
      const loaded = await s.init();
      this.turns = loaded.filter(isValidTurn).slice(-this.maxStored);
    }
    // 同步存储已在构造时载入，无需处理
  }

  append(role: ConversationRole, text: string, at: number = Date.now()): void {
    const clean = text.trim().slice(0, this.maxTextLength);
    if (!clean) return;
    this.turns.push({ role, text: clean, at });
    if (this.turns.length > this.maxStored) {
      this.turns = this.turns.slice(-this.maxStored);
    }
    this.persist();
  }

  /** 发给 LLM 的最近上下文（按时间顺序）。 */
  recent(limit: number = this.contextSize): ConversationTurn[] {
    if (limit <= 0) return [];
    return this.turns.slice(-limit);
  }

  all(): readonly ConversationTurn[] {
    return this.turns;
  }

  size(): number {
    return this.turns.length;
  }

  clear(): void {
    this.turns = [];
    const s = this.storage;
    if (!s) return;
    if (isAsyncStorage(s)) {
      // 异步清空：fire-and-forget，不阻塞对话
      s.clear().catch(() => {
        /* 落盘失败不影响对话 */
      });
      return;
    }
    try {
      if (s.clear) s.clear();
      else s.save([]);
    } catch {
      // 存储失败不影响对话
    }
  }

  /** 落盘：同步存储走 save，异步存储走 saveAll（fire-and-forget）。 */
  private persist(): void {
    const s = this.storage;
    if (!s) return;
    if (isAsyncStorage(s)) {
      s.saveAll(this.turns).catch(() => {
        /* 落盘失败不影响对话 */
      });
      return;
    }
    safeSaveSync(s, this.turns);
  }
}

function isValidTurn(t: unknown): t is ConversationTurn {
  if (!t || typeof t !== "object") return false;
  const r = t as Record<string, unknown>;
  return (
    (r.role === "user" || r.role === "assistant") &&
    typeof r.text === "string" &&
    typeof r.at === "number"
  );
}

function isAsyncStorage(s: unknown): s is ConversationStorageAsync {
  return (
    !!s &&
    (s as ConversationStorageAsync).isAsync === true &&
    typeof (s as ConversationStorageAsync).init === "function" &&
    typeof (s as ConversationStorageAsync).saveAll === "function"
  );
}

function safeLoadSync(storage: ConversationStorage | ConversationStorageAsync | null): ConversationTurn[] | null {
  if (!storage || isAsyncStorage(storage)) return null;
  try {
    const v = storage.load();
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function safeSaveSync(storage: ConversationStorage, turns: readonly ConversationTurn[]): void {
  try {
    storage.save(turns);
  } catch {
    // 配额满 / 隐私模式：静默降级为纯内存
  }
}

/** localStorage 存储（Tauri WebView 与浏览器均可用；不可用时返回 null）。 */
export function createLocalConversationStorage(key: string = STORAGE_KEY): ConversationStorage | null {
  let ls: Storage | undefined;
  try {
    ls = typeof window !== "undefined" ? window.localStorage : undefined;
  } catch {
    ls = undefined;
  }
  if (!ls) return null;
  const store = ls;
  return {
    load() {
      const raw = store.getItem(key);
      return raw ? (JSON.parse(raw) as ConversationTurn[]) : null;
    },
    save(turns) {
      store.setItem(key, JSON.stringify(turns));
    },
    clear() {
      store.removeItem(key);
    },
  };
}

/** 纯内存兜底（非浏览器 / 无 localStorage 时使用，不持久化）。 */
export class MemoryConversationStorage implements ConversationStorage {
  private data: ConversationTurn[] = [];
  load(): ConversationTurn[] | null {
    return this.data.length ? this.data : null;
  }
  save(turns: readonly ConversationTurn[]): void {
    this.data = [...turns];
  }
  clear(): void {
    this.data = [];
  }
}

/**
 * Tauri SQLite 异步存储：对话轮次全量落盘到 avatar_memory.db 的
 * conversation_turn 表。首启若 SQLite 为空但 localStorage 有旧记录，自动迁移并清除旧键。
 * 动态 import 插件，确保本模块在浏览器 / 测试环境被 import 时不会触发解析。
 */
const SQL_DB = "sqlite:avatar_memory.db";
const LEGACY_KEY = STORAGE_KEY;

export class TauriConversationStorage implements ConversationStorageAsync {
  readonly isAsync = true as const;
  private db: unknown = null;

  async init(): Promise<ConversationTurn[]> {
    try {
      const { default: Database } = await import("@tauri-apps/plugin-sql");
      const db = await Database.load(SQL_DB);
      this.db = db;
      await db.execute(
        `CREATE TABLE IF NOT EXISTS conversation_turn (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          role TEXT NOT NULL,
          text TEXT NOT NULL,
          at INTEGER NOT NULL
        )`,
      );
      const rows = await db.select<Array<{ role: string; text: string; at: number }>>(
        "SELECT role, text, at FROM conversation_turn ORDER BY id ASC",
      );
      const turns: ConversationTurn[] = rows.map((r) => ({
        role: r.role === "assistant" ? "assistant" : "user",
        text: r.text,
        at: r.at,
      }));
      // 首启迁移：SQLite 空 + localStorage 有旧记录 → 导入并清除旧键
      if (turns.length === 0) {
        const migrated = this.migrateFromLocalStorage();
        if (migrated.length) {
          await this.bulkInsert(migrated);
          return migrated;
        }
      }
      return turns;
    } catch (err) {
      console.warn("[TauriConversationStorage] init failed, falling back to memory:", err);
      this.db = null;
      return [];
    }
  }

  private migrateFromLocalStorage(): ConversationTurn[] {
    try {
      if (typeof window === "undefined" || !window.localStorage) return [];
      const raw = window.localStorage.getItem(LEGACY_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw) as ConversationTurn[];
      const valid = (Array.isArray(arr) ? arr : []).filter(isValidTurn);
      window.localStorage.removeItem(LEGACY_KEY);
      return valid;
    } catch {
      return [];
    }
  }

  private async bulkInsert(turns: readonly ConversationTurn[]): Promise<void> {
    const db = this.db as { execute: (sql: string, args?: unknown[]) => Promise<unknown> };
    for (const t of turns) {
      await db.execute("INSERT INTO conversation_turn (role, text, at) VALUES ($1, $2, $3)", [
        t.role,
        t.text,
        t.at,
      ]);
    }
  }

  async saveAll(turns: readonly ConversationTurn[]): Promise<void> {
    if (!this.db) return;
    const db = this.db as { execute: (sql: string, args?: unknown[]) => Promise<unknown> };
    try {
      await db.execute("DELETE FROM conversation_turn");
      for (const t of turns) {
        await db.execute("INSERT INTO conversation_turn (role, text, at) VALUES ($1, $2, $3)", [
          t.role,
          t.text,
          t.at,
        ]);
      }
    } catch (err) {
      console.warn("[TauriConversationStorage] saveAll failed:", err);
    }
  }

  async clear(): Promise<void> {
    if (!this.db) return;
    const db = this.db as { execute: (sql: string) => Promise<unknown> };
    try {
      await db.execute("DELETE FROM conversation_turn");
    } catch {
      /* ignore */
    }
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.removeItem(LEGACY_KEY);
      }
    } catch {
      /* ignore */
    }
  }
}

/**
 * 自动选择存储后端：
 *  - Tauri webview → SQLite 异步落盘
 *  - 浏览器 / Web → localStorage（退回同步）
 *  - 其他 → 纯内存
 */
export function createConversationStorage(): ConversationStorage | ConversationStorageAsync {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    return new TauriConversationStorage();
  }
  if (typeof window !== "undefined" && window.localStorage) {
    return createLocalConversationStorage() ?? new MemoryConversationStorage();
  }
  return new MemoryConversationStorage();
}
