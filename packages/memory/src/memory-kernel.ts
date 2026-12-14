// ============================================================
// MemoryKernel — 三表持久层 (v0.1.0-alpha Kernel Skeleton)
// ============================================================
// 设计原则（对齐 BOSS 战略壁垒 #2）：
//   - user_profile:    用户画像键值对（如 user_name、work_style）
//   - interaction_log: append-only 交互历史（每次物理/社交事件落盘）
//   - emotion_memory:  情绪记忆（带 PAD 三轴快照的情感标定事件）
//
// MemoryKernel 是 AvatarKernel 的聚合子模块，不依赖全局单例。
// 构造函数接收 StorageAdapter，保证不同环境可注入不同适配器。
// ============================================================

import type { EmotionalState } from "@avatar-os/primitives";
import {
  StorageAdapter,
  createDefaultAdapter,
} from "./storage-adapter";
import { type FactCategory, type MemoryFact, MAX_FACTS } from "./memory-facts";
import { MemoryStore } from "./sqlite-store";

// ------- 数据接口 -------

export interface MemoryUserProfile {
  key: string;
  value: string;
  confidence: number;
  updatedAt: number;
}

export interface InteractionLog {
  id: number;
  eventType: string;
  payload?: string;
  importanceScore: number;
  timestamp: number;
}

export interface EmotionMemory {
  id: number;
  trigger: string;           // 触发事件类型
  valence: number;           // PAD 愉悦度 (-1~1)
  arousal: number;           // PAD 唤醒度 (0~1)
  stability: number;         // PAD 稳定度 (0~1)
  /** 情绪快照的完整 PAD 状态，JSON 序列化存储 */
  padSnapshot?: string;
  importanceScore: number;
  timestamp: number;
}

// ------- MemoryKernel -------

export class MemoryKernel {
  public static readonly SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS user_profile (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      confidence REAL DEFAULT 1.0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS interaction_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      payload TEXT,
      importance_score REAL DEFAULT 0.5,
      timestamp INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS emotion_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger TEXT NOT NULL,
      valence REAL DEFAULT 0.0,
      arousal REAL DEFAULT 0.3,
      stability REAL DEFAULT 1.0,
      pad_snapshot TEXT,
      importance_score REAL DEFAULT 0.5,
      timestamp INTEGER NOT NULL
    );

    -- 索引：按时间降序查最近交互 / 情绪
    CREATE INDEX IF NOT EXISTS idx_interaction_ts
      ON interaction_log(timestamp DESC);

    CREATE INDEX IF NOT EXISTS idx_emotion_ts
      ON emotion_memory(timestamp DESC);

    -- 长期记忆事实表：大模型从聊天提炼的"关于她的事"（与 user_profile 解耦）
    CREATE TABLE IF NOT EXISTS memory_fact (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      text TEXT NOT NULL,
      source_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(category, text)
    );
  `;

  private readonly store: MemoryStore;

  constructor(adapter?: StorageAdapter) {
    this.store = new MemoryStore(adapter ?? createDefaultAdapter());
  }

  public async init(): Promise<void> {
    await this.store.init();
    const profileCount = (await this.store.listProfiles()).length;
    console.log(
      `[MemoryKernel] initialized. profiles=${profileCount}, ` +
        `DDL: user_profile + interaction_log + emotion_memory`,
    );
  }

  // ------- User Profile（统一委托给 MemoryStore，消除双实现技术债） -------

  public async saveProfile(key: string, value: string, confidence = 1.0): Promise<void> {
    await this.store.rememberProfile(key, value, confidence);
  }

  public async getProfile(key: string): Promise<MemoryUserProfile | null> {
    return await this.store.recall(key);
  }

  // ------- Interaction Log -------

  public async recordInteraction(event: {
    eventType: string;
    payload?: string;
    importanceScore?: number;
  }): Promise<void> {
    await this.store.remember({
      eventType: event.eventType,
      payload: event.payload,
      importanceScore: event.importanceScore ?? 0.5,
      timestamp: Date.now(),
    });
  }

  // ------- Emotion Memory -------

  public async recordEmotion(trigger: string, emotionalState: EmotionalState, importanceScore = 0.5): Promise<void> {
    const snapshot: EmotionMemory = {
      id: 0,
      trigger,
      valence: emotionalState.valence,
      arousal: emotionalState.arousal,
      stability: emotionalState.stability,
      padSnapshot: JSON.stringify(emotionalState),
      importanceScore,
      timestamp: Date.now(),
    };
    const key = `emotion:${Date.now()}`;
    await this.store.rememberProfile(key, JSON.stringify(snapshot), importanceScore);
  }

  // ------- 长期记忆事实（统一委托给 MemoryStore） -------

  public async saveFact(category: FactCategory, text: string, at: number = Date.now()): Promise<MemoryFact | null> {
    return await this.store.saveFact(category, text, at);
  }

  public async listFacts(): Promise<MemoryFact[]> {
    return await this.store.listFacts();
  }

  public async listActiveFacts(now: number = Date.now()): Promise<MemoryFact[]> {
    return await this.store.listActiveFacts(now);
  }

  public async deleteFact(id: number): Promise<void> {
    await this.store.deleteFact(id);
  }

  public async clearFacts(): Promise<void> {
    await this.store.clearFacts();
  }

  public async pruneFacts(cap: number = MAX_FACTS): Promise<number> {
    return await this.store.pruneFacts(cap);
  }

  // ------- 查询 -------

  public getDdl(): string {
    return MemoryKernel.SCHEMA_DDL;
  }
}
