import { describe, expect, test } from "vitest";
import { buildChatSystemPrompt } from "./persona";
import type { CompanionSettings } from "./companion-settings";

const base: CompanionSettings = {
  brainMode: "rule",
  companionName: "VOID",
  userNickname: "",
  personaText: "",
  cloudPreset: "deepseek",
  cloudBaseUrl: "",
  cloudApiKey: "",
  cloudModel: "",
  ollamaEndpoint: "",
  ollamaModel: "",
};

describe("buildChatSystemPrompt 记忆注入（需求 1c）", () => {
  test("无记忆时不加'你记得关于她的事'一节", () => {
    const p = buildChatSystemPrompt(base, new Date(), "你是 VOID");
    expect(p).not.toContain("你记得关于她的事");
  });

  test("有记忆时加入该节，并带'不要每句都提'的自然使用指引", () => {
    const p = buildChatSystemPrompt(base, new Date(), "你是 VOID", ["她叫小林", "她爱猫"]);
    expect(p).toContain("你记得关于她的事");
    expect(p).toContain("- 她叫小林");
    expect(p).toContain("- 她爱猫");
    expect(p).toContain("不要每句都提");
    expect(p).toContain("不要像背书");
  });

  test("记忆条目为空数组时等价于无记忆", () => {
    const p = buildChatSystemPrompt(base, new Date(), "你是 VOID", []);
    expect(p).not.toContain("你记得关于她的事");
  });

  test("向后兼容：底线与格式要求仍在", () => {
    const p = buildChatSystemPrompt(base, new Date(), "你是 VOID");
    expect(p).toContain("结合之前的聊天记录自然接话");
  });
});
