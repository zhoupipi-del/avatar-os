import { describe, expect, test, vi, beforeEach } from "vitest";

// 内存假 DB：模拟 @tauri-apps/plugin-sql 的行为（execute/select）
const fakeRows: Array<{ role: string; text: string; at: number }> = [];

const fakeDb = {
  execute: vi.fn(async (sql: string, args?: unknown[]) => {
    const s = String(sql).trim().toUpperCase();
    if (s.startsWith("CREATE TABLE")) return;
    if (s.startsWith("DELETE FROM")) {
      fakeRows.length = 0;
      return;
    }
    if (s.startsWith("INSERT INTO") && args && args.length >= 3) {
      fakeRows.push({ role: String(args[0]), text: String(args[1]), at: Number(args[2]) });
    }
  }),
  select: vi.fn(async () => fakeRows),
};

vi.mock("@tauri-apps/plugin-sql", () => ({
  default: {
    load: vi.fn(async () => fakeDb),
  },
}));

import { TauriConversationStorage } from "./conversation-memory";

describe("TauriConversationStorage (需求 1a: SQLite 全量落盘 + 迁移)", () => {
  beforeEach(() => {
    fakeRows.length = 0;
    fakeDb.execute.mockClear();
    fakeDb.select.mockClear();
    // 清掉可能残留的全局 window 桩
    // @ts-expect-error 测试侧清理
    delete globalThis.window;
  });

  test("init 在 SQLite 为空且无旧 localStorage 时返回空数组", async () => {
    const s = new TauriConversationStorage();
    const turns = await s.init();
    expect(turns).toEqual([]);
    expect(fakeDb.execute).toHaveBeenCalledWith(expect.stringContaining("CREATE TABLE IF NOT EXISTS conversation_turn"));
  });

  test("saveAll 全量落盘后，init 能重新读回（SQLite 持久）", async () => {
    const s = new TauriConversationStorage();
    await s.init();
    await s.saveAll([
      { role: "user", text: "我叫小林", at: 1 },
      { role: "assistant", text: "你好小林", at: 2 },
    ]);
    // 模拟进程重启：新实例重新 init，从同一（假）DB 读回
    const s2 = new TauriConversationStorage();
    const back = await s2.init();
    expect(back).toHaveLength(2);
    expect(back[0]).toEqual({ role: "user", text: "我叫小林", at: 1 });
  });

  test("首启迁移：SQLite 空 + localStorage 有旧记录 → 导入并清除旧键", async () => {
    const store: Record<string, string> = {};
    (globalThis as unknown as { window: { localStorage: Storage } }).window = {
      localStorage: {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => {
          store[k] = v;
        },
        removeItem: (k: string) => {
          delete store[k];
        },
      } as unknown as Storage,
    };
    store["avataros:conversation:v1"] = JSON.stringify([
      { role: "user", text: "旧记录还在", at: 100 },
    ]);
    const s = new TauriConversationStorage();
    const turns = await s.init();
    expect(turns).toHaveLength(1);
    expect(turns[0].text).toBe("旧记录还在");
    // 迁移后旧键应被清除
    expect(store["avataros:conversation:v1"]).toBeUndefined();
  });

  test("clear 清空 SQLite 表中的对话", async () => {
    const s = new TauriConversationStorage();
    await s.init();
    await s.saveAll([{ role: "user", text: "临时话题", at: 5 }]);
    await s.clear();
    const s2 = new TauriConversationStorage();
    const back = await s2.init();
    expect(back).toHaveLength(0);
  });
});
