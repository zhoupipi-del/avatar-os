import { describe, expect, test } from "vitest";
import {
  normalizeFactText,
  isFaded,
  containsSensitive,
  mergeFacts,
  enforceCap,
  normalizeIncomingFact,
  MAX_FACTS,
  FACT_CATEGORIES,
  type MemoryFact,
} from "../src/memory-facts";

const DAY = 24 * 3600 * 1000;

function mk(id: number, category: MemoryFact["category"], text: string, updatedAt: number, sourceAt = updatedAt): MemoryFact {
  return { id, category, text, sourceAt, updatedAt };
}

describe("memory-facts 纯函数层", () => {
  test("normalizeFactText: 去首尾空白、合并中间空白、超长截断到 200", () => {
    expect(normalizeFactText("  她喜欢  喝咖啡  ")).toBe("她喜欢 喝咖啡");
    const long = "x".repeat(500);
    expect(normalizeFactText(long)).toHaveLength(200);
  });

  test("isFaded: 30 天边界——正好 30 天不算淡出，超过才淡出", () => {
    const now = 1_000_000_000_000;
    // 正好 30 天前：now - updatedAt == 30d，不 > 30d → 不淡出
    expect(isFaded(now - 30 * DAY, now, 30)).toBe(false);
    // 31 天前：淡出
    expect(isFaded(now - 31 * DAY, now, 30)).toBe(true);
    // 1 天前：不淡出
    expect(isFaded(now - 1 * DAY, now, 30)).toBe(false);
  });

  test("containsSensitive: 命中兜底关键词判敏感（大小写不敏感）", () => {
    expect(containsSensitive("我的密码是 123456")).toBe(true);
    expect(containsSensitive("PASSWORD 忘了")).toBe(true);
    expect(containsSensitive("她叫小林")).toBe(false);
    expect(containsSensitive("我家的银行卡在抽屉")).toBe(true);
  });

  test("normalizeIncomingFact: 空文本/敏感/非法分类的规范化", () => {
    expect(normalizeIncomingFact({ category: "name", text: "   " })).toBeNull();
    expect(normalizeIncomingFact({ category: "name", text: "我的密码是123" })).toBeNull();
    const f = normalizeIncomingFact({ category: "banana", text: "她叫小林" });
    expect(f).not.toBeNull();
    expect(f!.category).toBe("other"); // 非法分类归 other
    expect(f!.text).toBe("她叫小林");
    expect(f!.id).toBe(0); // id 由存储层分配
    const valid = normalizeIncomingFact({ category: "name", text: "她叫小林" });
    expect(valid!.category).toBe("name");
  });

  test("mergeFacts: 同一 (category,text) 去重，冲突取较大 updatedAt", () => {
    const existing = [mk(1, "name", "她叫小林", 1000)];
    const incoming = [mk(0, "name", "她叫小林", 5000)]; // 不同 sourceAt 但同 key
    const merged = mergeFacts(existing, incoming);
    expect(merged).toHaveLength(1);
    expect(merged[0].updatedAt).toBe(5000);
  });

  test("mergeFacts: 不同事实保留多条", () => {
    const existing = [mk(1, "name", "她叫小林", 1000)];
    const incoming = [mk(0, "preference", "她爱猫", 2000), mk(0, "name", "她叫小林", 5000)];
    const merged = mergeFacts(existing, incoming);
    expect(merged).toHaveLength(2);
  });

  test("enforceCap: 超过上限只保留 updated_at 最新的 cap 条", () => {
    const over = MAX_FACTS + 20;
    const facts: MemoryFact[] = [];
    for (let i = 1; i <= over; i++) {
      // id 越大 updatedAt 越大 → 最新的应被保留
      facts.push(mk(i, "other", `事实${i}`, i));
    }
    const capped = enforceCap(facts, MAX_FACTS);
    expect(capped).toHaveLength(MAX_FACTS);
    // 被保留的应是 id 最大的 50 条（updatedAt 最新）
    const ids = capped.map((f) => f.id).sort((a, b) => a - b);
    expect(ids[0]).toBe(over - MAX_FACTS + 1);
    expect(ids[ids.length - 1]).toBe(over);
  });

  test("FACT_CATEGORIES 是固定 8 类，提取器只能落到其中之一", () => {
    expect(FACT_CATEGORIES).toEqual([
      "name",
      "preference",
      "schedule",
      "people",
      "work",
      "health",
      "event",
      "other",
    ]);
  });
});
