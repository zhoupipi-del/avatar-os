import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "../src/sqlite-store";
import { MemoryKernel } from "../src/memory-kernel";
import { createDefaultAdapter } from "../src/storage-adapter";

/**
 * 锁定 StorageAdapter 异步化后的 MemoryStore 契约。
 * node 环境下 createDefaultAdapter 返回 MemoryOnlyAdapter（纯内存），
 * 与 Tauri 下 SQLiteStorageAdapter 共享同一套 async 接口，行为一致。
 */
describe("MemoryStore async contract (node fallback)", () => {
  test("init → remember → bonus → recall → dumpEvents 全链路 async 可跑", async () => {
    const store = new MemoryStore();
    await store.init();

    // 初始无交互 → bonus 为 0
    expect(store.getRecentInteractionBonus()).toBe(0);

    await store.remember({
      eventType: "CLICK_TOUCH",
      importanceScore: 0.8,
      timestamp: Date.now(),
    });

    // 刚互动完 → bonus 应立即 > 0（同步热路径，不依赖异步读）
    expect(store.getRecentInteractionBonus()).toBeGreaterThan(0);

    await store.rememberProfile("user_name", "BOSS", 1.0);
    const rec = await store.recall("user_name");
    expect(rec?.value).toBe("BOSS");

    const events = await store.dumpEvents();
    expect(events.length).toBe(1);
    expect(events[0].eventType).toBe("CLICK_TOUCH");
  });

  test("createDefaultAdapter 在 node 下返回可用适配器（内存兜底）", () => {
    const a = createDefaultAdapter();
    expect(a).toBeDefined();
    expect(typeof a.init).toBe("function");
    expect(typeof a.insertLifecycleEvent).toBe("function");
  });
});

describe("需求#1: schema.sql 不预置 '张老师'，且含 memory_fact 表", () => {
  test("schema.sql 无任何预置 user_profile 数据（不覆盖真名）", () => {
    const here = fileURLToPath(new URL(".", import.meta.url));
    const sql = readFileSync(here + "../src/schema.sql", "utf-8");
    expect(sql).not.toContain("张老师");
    expect(sql).not.toContain("INSERT");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS user_profile");
  });

  test("schema.sql 含长期记忆事实表 memory_fact（id/category/text/source_at/updated_at）", () => {
    const here = fileURLToPath(new URL(".", import.meta.url));
    const sql = readFileSync(here + "../src/schema.sql", "utf-8");
    expect(sql).toContain("memory_fact");
    expect(sql).toContain("source_at");
    expect(sql).toContain("updated_at");
  });
});

describe("需求#1: init 后 user_profile 为空（不残留预置数据）", () => {
  test("MemoryStore.init 后 user_profile 为空", async () => {
    const store = new MemoryStore();
    await store.init();
    const profiles = await store.listProfiles();
    expect(profiles).toHaveLength(0);
    expect(await store.recall("user_name")).toBeNull();
  });

  test("MemoryKernel.init 后无 '张老师' 等预置画像", async () => {
    const kernel = new MemoryKernel();
    await kernel.init();
    expect(await kernel.getProfile("user_name")).toBeNull();
  });
});

describe("需求#4: 长期记忆事实——冲突更新 + ≤50 条", () => {
  test("saveFact 同一 (category,text) 再次写入只刷新 updated_at（冲突更新）", async () => {
    const store = new MemoryStore();
    await store.init();
    const t0 = 1000;
    const t1 = 9999;
    await store.saveFact("name", "她叫小林", t0);
    const first = await store.listFacts();
    expect(first).toHaveLength(1);
    expect(first[0].updatedAt).toBe(t0);

    await store.saveFact("name", "她叫小林", t1);
    const second = await store.listFacts();
    expect(second).toHaveLength(1); // 去重，未新增行
    expect(second[0].updatedAt).toBe(t1); // updated_at 被刷新
    expect(second[0].id).toBe(first[0].id); // 同一条
  });

  test("saveFact 不会记下敏感信息（密码等兜底拦截）", async () => {
    const store = new MemoryStore();
    await store.init();
    const res = await store.saveFact("other", "我的密码是123456", Date.now());
    expect(res).toBeNull();
    expect(await store.listFacts()).toHaveLength(0);
  });

  test("pruneFacts 保证全局 ≤ 50 条（保留 updated_at 最新的）", async () => {
    const store = new MemoryStore();
    await store.init();
    const now = 10_000_000;
    for (let i = 1; i <= 70; i++) {
      // 每条不同文本 + 递增时间戳
      await store.saveFact("other", `杂事${i}`, now + i);
    }
    expect(await store.listFacts()).toHaveLength(70);
    const removed = await store.pruneFacts(50);
    expect(removed).toBe(20);
    const after = await store.listFacts();
    expect(after).toHaveLength(50);
    // 保留的应是时间戳最大的 50 条 → 文本 "杂事21".."杂事70"
    const texts = after.map((f) => f.text).sort();
    expect(texts[0]).toBe("杂事21");
    expect(texts[texts.length - 1]).toBe("杂事70");
  });

  test("listActiveFacts 排除已淡出（>30天）的事实，保留近期", async () => {
    const store = new MemoryStore();
    await store.init();
    const now = 100_000_000;
    await store.saveFact("name", "最近认识的朋友", now - 1 * 86400000); // 1 天前
    await store.saveFact("event", "一个多月前的事", now - 40 * 86400000); // 40 天前（已淡出）
    const active = await store.listActiveFacts(now);
    expect(active).toHaveLength(1);
    expect(active[0].text).toBe("最近认识的朋友");
  });
});

