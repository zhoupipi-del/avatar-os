import { describe, expect, test, vi } from "vitest";
import { MemoryExtractor } from "./memory-extractor";
import { memoryStore } from "@avatar-os/memory";
import type { LlmProvider } from "./llm-provider";
import type { ConversationTurn } from "./conversation-memory";

function fakeProvider(responseJson: string): LlmProvider {
  return {
    name: "fake",
    isAvailable: async () => true,
    complete: vi.fn(async () => responseJson),
  };
}

function turns(n: number): ConversationTurn[] {
  const out: ConversationTurn[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ role: i % 2 === 0 ? "user" : "assistant", text: `t${i}`, at: i });
  }
  return out;
}

describe("MemoryExtractor (需求 1b: 从对话提炼长期记忆)", () => {
  test("从 LLM 返回的 JSON 提炼事实并落盘", async () => {
    const provider = fakeProvider(
      JSON.stringify({
        facts: [
          { category: "name", text: "她叫小林" },
          { category: "preference", text: "她爱猫" },
        ],
      }),
    );
    await memoryStore.init();
    await memoryStore.clearFacts();
    const ex = new MemoryExtractor({ getProvider: () => provider, getTranscript: () => turns(8) });
    await ex.forceExtract();
    const facts = await memoryStore.listFacts();
    expect(facts.map((f) => f.text).sort()).toEqual(["她叫小林", "她爱猫"]);
  });

  test("敏感事实被 saveFact 兜底拦截，不入盘", async () => {
    const provider = fakeProvider(
      JSON.stringify({ facts: [{ category: "other", text: "我的密码是123456" }] }),
    );
    await memoryStore.init();
    await memoryStore.clearFacts();
    const ex = new MemoryExtractor({ getProvider: () => provider, getTranscript: () => turns(8) });
    await ex.forceExtract();
    expect(await memoryStore.listFacts()).toHaveLength(0);
  });

  test("LLM 输出无法解析时静默吞掉，不抛错、不影响对话", async () => {
    const provider = fakeProvider("这不是 json");
    await memoryStore.init();
    await memoryStore.clearFacts();
    const ex = new MemoryExtractor({ getProvider: () => provider, getTranscript: () => turns(8) });
    await expect(ex.forceExtract()).resolves.toBeUndefined();
    expect(await memoryStore.listFacts()).toHaveLength(0);
  });

  test("攒够 minTurns 轮后 noteTurn 自动触发后台提取", async () => {
    const provider = fakeProvider(JSON.stringify({ facts: [{ category: "name", text: "她叫小林" }] }));
    await memoryStore.init();
    await memoryStore.clearFacts();
    const ex = new MemoryExtractor({
      getProvider: () => provider,
      getTranscript: () => turns(8),
      minTurns: 3,
    });
    ex.noteTurn({ role: "user", text: "我叫小林", at: 1 });
    ex.noteTurn({ role: "assistant", text: "你好", at: 2 });
    ex.noteTurn({ role: "user", text: "记住我叫小林", at: 3 }); // 第 3 轮 → 触发
    await new Promise((r) => setTimeout(r, 30));
    const facts = await memoryStore.listFacts();
    expect(facts.some((f) => f.text === "她叫小林")).toBe(true);
  });
});
