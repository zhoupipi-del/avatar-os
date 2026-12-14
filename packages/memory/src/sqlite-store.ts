/**
 * Memory Lite — SQLite 持久层适配器
 *
 * 真实持久化：通过 StorageAdapter 抽象层落盘。
 * 当前环境注入 LocalStorageAdapter（浏览器真实写入 localStorage），
 * 逻辑表结构严格对齐 schema.sql（user_profile + lifecycle_event）。
 * 生产 Tauri 环境可注入 SqliteAdapter 执行 schema.sql 的 DDL。
 */

import { clamp01 } from "@avatar-os/primitives";
import {
  StorageAdapter,
  LocalStorageAdapter,
  createDefaultAdapter,
  UserProfileRecord,
  LifecycleEventRecord,
  MemoryFactRecord,
} from "./storage-adapter";
import {
  type FactCategory,
  type MemoryFact,
  normalizeIncomingFact,
  isFaded,
  enforceCap,
  MAX_FACTS,
} from "./memory-facts";

export interface UserProfile {
  key: string;
  value: string;
  confidence: number;
  updatedAt: number;
}

export interface LifecycleEvent {
  eventType: string; // e.g., 'WORK_LATE', 'CLICK_TOUCH', 'WORK_FATIGUE'
  payload?: string; // JSON 数据
  importanceScore: number; // 0.0 - 1.0，> 0.8 才进入长期回忆
  timestamp: number;
}

// 兼容旧接口别名
export type MemoryEvent = LifecycleEvent;

export class MemoryStore {
  private adapter: StorageAdapter;
  /** 最近一次交互事件的时间戳缓存，供 getRecentInteractionBonus 同步热路径使用 */
  private lastEventTs: number | null = null;

  // SQLite 表结构 DDL — 与 schema.sql 同步（Tauri 生产环境执行）
  public readonly INIT_DDL = `
    CREATE TABLE IF NOT EXISTS user_profile (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      confidence REAL DEFAULT 1.0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS lifecycle_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      payload TEXT,
      importance_score REAL DEFAULT 0.5,
      timestamp INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_fact (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      text TEXT NOT NULL,
      source_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(category, text)
    );
  `;

  /** 事实变更订阅者（UI 删除/清空后刷新用） */
  private factListeners = new Set<() => void>();

  constructor(adapter?: StorageAdapter) {
    this.adapter = adapter ?? createDefaultAdapter();
  }

  public async init(): Promise<void> {
    await this.adapter.init();
    const profileCount = (await this.adapter.getAllUserProfile()).length;
    const events = await this.adapter.getAllLifecycleEvents(200);
    this.lastEventTs = events.length
      ? events.reduce((m, e) => Math.max(m, e.timestamp), 0)
      : null;
    console.log(
      `[MemoryStore] initialized. profiles=${profileCount}, events=${events.length}. ` +
        `DDL (Tauri prod): user_profile + lifecycle_event + memory_fact`,
    );
  }

  /** 订阅事实变更（删除/清空后回调，用于刷新 UI） */
  public onFactsChanged(cb: () => void): () => void {
    this.factListeners.add(cb);
    return () => this.factListeners.delete(cb);
  }

  private emitFactsChanged() {
    this.factListeners.forEach((cb) => {
      try {
        cb();
      } catch {
        /* 单个订阅者异常不影响其他 */
      }
    });
  }

  /** 写入一条行为/生命周期事件到本地持久层 */
  public async remember(event: LifecycleEvent): Promise<void> {
    const row: LifecycleEventRecord = {
      id: 0,
      eventType: event.eventType,
      payload: event.payload,
      importanceScore: event.importanceScore,
      timestamp: event.timestamp,
    };
    this.lastEventTs = event.timestamp;
    await this.adapter.insertLifecycleEvent(row);
    console.log(
      `[MemoryStore INSERT] lifecycle_event: type=${event.eventType}, ` +
        `importance=${event.importanceScore.toFixed(2)}`,
    );
  }

  /** 读取用户画像（长期记忆） */
  public async recall(key: string): Promise<UserProfile | null> {
    const rec = await this.adapter.getUserProfile(key);
    if (!rec) return null;
    return { key: rec.key, value: rec.value, confidence: rec.confidence, updatedAt: rec.updatedAt };
  }

  /** 直接写入用户画像键值 */
  public async rememberProfile(key: string, value: string, confidence = 1.0): Promise<void> {
    const rec: UserProfileRecord = { key, value, confidence, updatedAt: Date.now() };
    await this.adapter.upsertUserProfile(rec);
    console.log(`[MemoryStore UPSERT] user_profile: ${key}=${value}`);
  }

  public async dumpEvents(): Promise<LifecycleEventRecord[]> {
    return await this.adapter.getAllLifecycleEvents();
  }

  // ------- 长期记忆事实（大模型从聊天提炼的"关于她的事"） -------

  /**
   * 记住一条事实：category + 文本。冲突更新（同一 category+文本只刷新 updated_at）。
   * 返回落盘后的事实（含分配到的 id），失败返回 null。
   */
  public async saveFact(category: FactCategory, text: string, at: number = Date.now()): Promise<MemoryFact | null> {
    const fact = normalizeIncomingFact({ category, text }, at);
    if (!fact) return null;
    const rec: MemoryFactRecord = {
      id: 0,
      category: fact.category,
      text: fact.text,
      sourceAt: fact.sourceAt,
      updatedAt: fact.updatedAt,
    };
    await this.adapter.insertMemoryFact(rec);
    // 重新读取以拿到真实 id（SQLite 自增 / localStorage 内存分配）
    const all = await this.adapter.getAllMemoryFacts();
    const stored = all.find((f) => f.category === fact.category && f.text === fact.text) ?? null;
    this.emitFactsChanged();
    return stored
      ? { id: stored.id, category: stored.category as FactCategory, text: stored.text, sourceAt: stored.sourceAt, updatedAt: stored.updatedAt }
      : null;
  }

  /** 读取全部事实（按 updated_at 降序）。fadedOnly 可只取已淡出的，默认全部。 */
  public async listFacts(): Promise<MemoryFact[]> {
    const rows = await this.adapter.getAllMemoryFacts();
    return rows.map((r) => ({
      id: r.id,
      category: r.category as FactCategory,
      text: r.text,
      sourceAt: r.sourceAt,
      updatedAt: r.updatedAt,
    }));
  }

  /** 注入对话用的"活"事实：排除已淡出（>30 天未确认）的，按 updated_at 降序。 */
  public async listActiveFacts(now: number = Date.now()): Promise<MemoryFact[]> {
    const all = await this.listFacts();
    return all.filter((f) => !isFaded(f.updatedAt, now));
  }

  public async deleteFact(id: number): Promise<void> {
    await this.adapter.deleteMemoryFact(id);
    this.emitFactsChanged();
  }

  public async clearFacts(): Promise<void> {
    await this.adapter.clearMemoryFacts();
    this.emitFactsChanged();
  }

  /**
   * 硬上限裁剪：保留 updated_at 最新的 cap 条，删除其余（旧的）。
   * 提取器每轮落盘后调用，保证全局 ≤ cap（默认 50，对齐需求"≤50 条"）。
   * 返回实际删除的条数。
   */
  public async pruneFacts(cap: number = MAX_FACTS): Promise<number> {
    const all = await this.listFacts();
    if (all.length <= cap) return 0;
    const kept = new Set(enforceCap(all, cap).map((f) => f.id));
    let removed = 0;
    for (const f of all) {
      if (!kept.has(f.id)) {
        await this.deleteFact(f.id);
        removed++;
      }
    }
    return removed;
  }

  public async deleteProfile(key: string): Promise<void> {
    await this.adapter.deleteUserProfile(key);
  }

  public async listProfiles(): Promise<UserProfile[]> {
    const rows = await this.adapter.getAllUserProfile();
    return rows.map((r) => ({ key: r.key, value: r.value, confidence: r.confidence, updatedAt: r.updatedAt }));
  }

  /**
   * O6 记忆生产者：返回"记忆甜度" 0.0~1.0。
   * 依据最近一次交互事件距今的时间衰减——刚互动过 → 接近 1，
   * 长时间无人理睬 → 趋近 0。该值喂给 DriveEngine 的孤独压力乘性衰减，
   * 实现"最近的陪伴能缓解孤独"的壁垒行为。
   */
  public getRecentInteractionBonus(): number {
    if (this.lastEventTs == null) return 0;
    const hoursAgo = (Date.now() - this.lastEventTs) / 3_600_000;
    // 指数快速衰减模型 (tau = 0.3h ≈ 18min)：
    //   刚互动完 bonus≈0.9（记忆抚慰，孤独压到 ~0.19，不打扰用户）；
    //   离场 30min bonus≈0.19 → 孤独压强≈0.69 > 0.65，精准触发 PEEK 想念探头。
    // 替换原 12h 线性衰减（一次互动后 12h 内都把孤独压在阈值下，演示 100% 哑火）。
    // 注意：本方法刻意保持同步，以适配 LifeLoop 每 tick 的同步 interactionBonusProvider
    // 热路径；lastEventTs 在 remember 写入与 init 加载时同步更新。
    return clamp01(Math.exp(-hoursAgo / 0.3));
  }

  // 兼容旧接口（App.tsx 调用 logInteraction）
  public async logInteraction(event: string): Promise<void> {
    await this.remember({
      eventType: event,
      importanceScore: 0.5,
      timestamp: Date.now(),
    });
  }
}

export const memoryStore = new MemoryStore();
