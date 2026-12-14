/**
 * SQLiteStorageAdapter — Tauri 生产环境真实持久化
 *
 * 通过 tauri-plugin-sql 把 user_profile + lifecycle_event 落盘到 SQLite。
 * 仅在 Tauri webview（window.__TAURI_INTERNALS__ 存在）下被 createDefaultAdapter 选用；
 * 非 Tauri 环境构造或调用会安全失败（不抛崩，仅告警），由上层降级处理。
 *
 * 2026-07-21：实现 StorageAdapter 的异步接口（Database.load / execute / select 均为异步）。
 */

import type Database from "@tauri-apps/plugin-sql";
import {
  StorageAdapter,
  UserProfileRecord,
  LifecycleEventRecord,
  MemoryFactRecord,
} from "./storage-adapter";

const DB_PATH = "sqlite:avatar_memory.db";

export class SQLiteStorageAdapter implements StorageAdapter {
  private db: Database | null = null;

  public async init(): Promise<void> {
    if (this.db) return;
    try {
      // 延迟加载 Tauri 插件：本模块在 node 测试环境被 import 时不应触发解析。
      // 该插件只在 Tauri webview 运行时存在；非 Tauri 环境（含 node 测试）
      // 不会走到这里（createDefaultAdapter 在非 Tauri 下返回 MemoryOnlyAdapter）。
      const { default: DatabaseMod } = await import("@tauri-apps/plugin-sql");
      this.db = await DatabaseMod.load(DB_PATH);
      // 注意：tauri-plugin-sql 底层 rusqlite 的 execute 单次只接受一条语句，
      // 多条语句会抛 "cannot execute multiple statements"，必须拆分。
      await this.db.execute(
        `CREATE TABLE IF NOT EXISTS user_profile (
           key TEXT PRIMARY KEY,
           value TEXT NOT NULL,
           confidence REAL DEFAULT 1.0,
           updated_at INTEGER NOT NULL
         )`,
      );
      await this.db.execute(
        `CREATE TABLE IF NOT EXISTS lifecycle_event (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           event_type TEXT NOT NULL,
           payload TEXT,
           importance_score REAL DEFAULT 0.5,
           timestamp INTEGER NOT NULL
         )`,
      );
      await this.db.execute(
        `CREATE INDEX IF NOT EXISTS idx_lifecycle_event_ts ON lifecycle_event (timestamp DESC)`,
      );
      // 长期记忆事实表：category + text 作为业务唯一键（冲突更新只改 updated_at）。
      await this.db.execute(
        `CREATE TABLE IF NOT EXISTS memory_fact (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           category TEXT NOT NULL,
           text TEXT NOT NULL,
           source_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL,
           UNIQUE(category, text)
         )`,
      );
      console.log("[SQLiteStorageAdapter 🗄️] SQLite database linked and schema ensured.");
    } catch (err) {
      console.warn("[SQLiteStorageAdapter ⚠️] init failed, falling back to no-op:", err);
      this.db = null;
    }
  }

  private ensure(): Database {
    if (!this.db) {
      throw new Error("[SQLiteStorageAdapter] not initialized (call init() first)");
    }
    return this.db;
  }

  public async insertLifecycleEvent(event: LifecycleEventRecord): Promise<void> {
    const db = this.ensure();
    await db.execute(
      "INSERT INTO lifecycle_event (event_type, payload, importance_score, timestamp) VALUES ($1, $2, $3, $4)",
      [event.eventType, event.payload ?? null, event.importanceScore, event.timestamp],
    );
  }

  public async getAllLifecycleEvents(limit = 200): Promise<LifecycleEventRecord[]> {
    const db = this.ensure();
    const safeLimit = Math.max(1, Math.min(5000, Math.floor(limit)));
    const rows = await db.select<LifecycleEventRecord[]>(
      `SELECT id, event_type AS eventType, payload, importance_score AS importanceScore, timestamp
         FROM lifecycle_event ORDER BY timestamp DESC LIMIT $1`,
      [safeLimit],
    );
    return rows.map((r) => ({
      id: r.id,
      eventType: r.eventType,
      payload: r.payload ?? undefined,
      importanceScore: r.importanceScore,
      timestamp: r.timestamp,
    }));
  }

  public async upsertUserProfile(rec: UserProfileRecord): Promise<void> {
    const db = this.ensure();
    await db.execute(
      `INSERT INTO user_profile (key, value, confidence, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT(key) DO UPDATE SET
           value=excluded.value,
           confidence=excluded.confidence,
           updated_at=excluded.updated_at`,
      [rec.key, rec.value, rec.confidence, rec.updatedAt],
    );
  }

  public async getUserProfile(key: string): Promise<UserProfileRecord | null> {
    const db = this.ensure();
    const rows = await db.select<UserProfileRecord[]>(
      "SELECT key, value, confidence, updated_at AS updatedAt FROM user_profile WHERE key=$1",
      [key],
    );
    return rows[0] ?? null;
  }

  public async getAllUserProfile(): Promise<UserProfileRecord[]> {
    const db = this.ensure();
    return await db.select<UserProfileRecord[]>(
      "SELECT key, value, confidence, updated_at AS updatedAt FROM user_profile",
    );
  }

  public async deleteUserProfile(key: string): Promise<void> {
    const db = this.ensure();
    await db.execute("DELETE FROM user_profile WHERE key=$1", [key]);
  }

  public async insertMemoryFact(rec: MemoryFactRecord): Promise<void> {
    const db = this.ensure();
    // 冲突更新：同一 (category, text) 再次出现时只刷新 updated_at，保留首次 source_at。
    await db.execute(
      `INSERT INTO memory_fact (category, text, source_at, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT(category, text) DO UPDATE SET
           updated_at=excluded.updated_at,
           source_at=MIN(source_at, excluded.source_at)`,
      [rec.category, rec.text, rec.sourceAt, rec.updatedAt],
    );
  }

  public async getAllMemoryFacts(): Promise<MemoryFactRecord[]> {
    const db = this.ensure();
    const rows = await db.select<MemoryFactRecord[]>(
      `SELECT id, category, text, source_at AS sourceAt, updated_at AS updatedAt
         FROM memory_fact ORDER BY updated_at DESC`,
    );
    return rows.map((r) => ({
      id: r.id,
      category: r.category,
      text: r.text,
      sourceAt: r.sourceAt,
      updatedAt: r.updatedAt,
    }));
  }

  public async deleteMemoryFact(id: number): Promise<void> {
    const db = this.ensure();
    await db.execute("DELETE FROM memory_fact WHERE id=$1", [id]);
  }

  public async clearMemoryFacts(): Promise<void> {
    const db = this.ensure();
    await db.execute("DELETE FROM memory_fact");
  }
}
