import { describe, expect, it, vi } from "vitest";
import {
  AmbientRhythmDriver,
  DesktopContextMonitor,
  ambientRhythmBus,
  classifyForegroundWindow,
  formatDesktopContextForPrompt,
  parseMusicWindowTitle,
} from "./desktop-context";
import {
  CloudAsrClient,
  CompanionSpeechInput,
  type SpeechRecognizerLike,
} from "./speech-input";
import {
  deriveRelationshipTier,
  findTodaySpecialDates,
  formatRelationshipTierForPrompt,
  hasGreetedSpecialDateToday,
  markSpecialDateGreetedToday,
  setLatestRelationshipState,
} from "./date-and-relationship";
import { buildChatSystemPrompt, buildProactivePersona } from "./persona";
import { defaultSettingsFromEnv } from "./companion-settings";
import { NEUTRAL_RELATIONSHIP } from "@avatar-os/runtime";

describe("方向 1 & 4：前台在场共情 + 背景音乐识别与律动", () => {
  it("将常见工作/娱乐窗口脱敏归类，绝不原样暴露文档标题", () => {
    expect(classifyForegroundWindow("年度总结终稿_v3.docx - WPS 文字")?.category).toBe("writing");
    expect(classifyForegroundWindow("VoidVrmSkin.tsx - avatar-os - Visual Studio Code")?.category).toBe("coding");
    expect(classifyForegroundWindow("【4K】周杰伦演唱会 - 哔哩哔哩")?.category).toBe("video");
    expect(classifyForegroundWindow("原神")?.category).toBe("gaming");
  });

  it("命中隐私/金融/密码/无痕关键词时强制丢弃，返回 null", () => {
    expect(classifyForegroundWindow("中国工商银行个人网银 - Google Chrome")).toBeNull();
    expect(classifyForegroundWindow("修改登录密码 - Microsoft Edge")).toBeNull();
    expect(classifyForegroundWindow("New Tab - InPrivate - Microsoft Edge")).toBeNull();
    expect(classifyForegroundWindow("1Password - Vault")).toBeNull();
    expect(classifyForegroundWindow("AvatarOS Kernel")).toBeNull();
  });

  it("识别正在播放曲目的音乐窗口，忽略暂停/主页态", () => {
    expect(parseMusicWindowTitle("网易云音乐")).toBeNull();
    expect(parseMusicWindowTitle("Spotify Free")).toBeNull();
    expect(parseMusicWindowTitle("晴天 - 周杰伦 - 网易云音乐")).toEqual({
      playing: true,
      player: "网易云音乐",
      track: "晴天 - 周杰伦",
    });
    expect(parseMusicWindowTitle("QQ音乐 - 七里香 - 周杰伦")).toEqual({
      playing: true,
      player: "QQ音乐",
      track: "七里香 - 周杰伦",
    });
  });

  it("DesktopContextMonitor 统计连续工作时长并联动 ambientRhythmBus", async () => {
    let now = 1_000_000;
    let sample = {
      foregroundTitle: "论文初稿.docx - Microsoft Word",
      musicTitle: "晴天 - 周杰伦 - 网易云音乐",
    };
    const monitor = new DesktopContextMonitor({
      sampleImpl: async () => sample,
      now: () => now,
    });
    const first = await monitor.poll();
    expect(first?.activity?.category).toBe("writing");
    expect(first?.continuousMinutes).toBe(0);
    expect(ambientRhythmBus.active).toBe(true);
    expect(ambientRhythmBus.track).toBe("晴天 - 周杰伦");

    now += 35 * 60_000;
    const second = await monitor.poll();
    expect(second?.continuousMinutes).toBe(35);
    const prompt = formatDesktopContextForPrompt(second);
    expect(prompt).toContain("已连续约 35 分钟");
    expect(prompt).toContain("晴天 - 周杰伦");
    monitor.stop();
    expect(ambientRhythmBus.active).toBe(false);
  });

  it("AmbientRhythmDriver 平滑淡入淡出，输出有界头部律动角", () => {
    const driver = new AmbientRhythmDriver(96);
    expect(driver.update(false, 0.033)).toBe(0);
    let maxAbs = 0;
    for (let i = 0; i < 60; i++) {
      const deg = driver.update(true, 1 / 30);
      maxAbs = Math.max(maxAbs, Math.abs(deg));
    }
    expect(maxAbs).toBeGreaterThan(1.0);
    expect(maxAbs).toBeLessThan(5.0);
    // 停止听歌后平滑归零
    for (let i = 0; i < 120; i++) {
      driver.update(false, 1 / 30);
    }
    expect(driver.update(false, 1 / 30)).toBe(0);
  });
});

describe("方向 2：双向语音输入（开口即打断 + 云端/浏览器双通道识别）", () => {
  it("CloudAsrClient 调用 OpenAI 兼容 /audio/transcriptions 并返回文本", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ text: "  今天有点累  " }), { status: 200 }),
    );
    const client = new CloudAsrClient({
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKey: "sk-test",
      fetchImpl,
    });
    const text = await client.transcribe(new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }));
    expect(text).toBe("今天有点累");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.siliconflow.cn/v1/audio/transcriptions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
  });

  it("按下语音键瞬间立即触发 onInterrupt 打断上一轮回复，录完自动转写回调 onFinal", async () => {
    const onInterrupt = vi.fn();
    const onFinal = vi.fn();
    const onStateChange = vi.fn();
    const input = new CompanionSpeechInput({
      getSettings: () => ({
        voiceApiKey: "sk-voice",
        voiceBaseUrl: "https://api.siliconflow.cn/v1",
        cloudApiKey: "",
        cloudBaseUrl: "",
      }),
      onInterrupt,
      fetchImpl: async () => new Response(JSON.stringify({ text: "帮我唱首歌" }), { status: 200 }),
      startRecorder: async () => ({
        stop: async () => new Blob([new Uint8Array([9, 8, 7])], { type: "audio/webm" }),
        cancel: () => {},
      }),
    });

    await input.toggle({ onFinal, onStateChange });
    expect(onInterrupt).toHaveBeenCalledOnce();
    expect(input.getState()).toBe("listening");

    await input.toggle({ onFinal, onStateChange });
    expect(input.getState()).toBe("idle");
    expect(onFinal).toHaveBeenCalledWith("帮我唱首歌");
  });

  it("无语音 Key 时自动降级到浏览器 SpeechRecognition，支持实时 interim 与最终结果", async () => {
    let recInstance: SpeechRecognizerLike | null = null;
    const onInterim = vi.fn();
    const onFinal = vi.fn();
    const input = new CompanionSpeechInput({
      getSettings: () => ({
        voiceApiKey: "",
        voiceBaseUrl: "",
        cloudApiKey: "",
        cloudBaseUrl: "",
      }),
      createRecognizer: () => {
        recInstance = {
          lang: "",
          interimResults: false,
          continuous: false,
          onresult: null,
          onerror: null,
          onend: null,
          start: vi.fn(),
          stop: vi.fn(),
          abort: vi.fn(),
        };
        return recInstance;
      },
    });

    await input.start({ onInterim, onFinal });
    expect(input.getState()).toBe("listening");
    recInstance!.onresult?.({
      results: [Object.assign([{ transcript: "晚安" }], { isFinal: false })],
    });
    expect(onInterim).toHaveBeenCalledWith("晚安");

    recInstance!.onresult?.({
      results: [Object.assign([{ transcript: "晚安啦" }], { isFinal: true })],
    });
    expect(onFinal).toHaveBeenCalledWith("晚安啦");
    expect(input.getState()).toBe("idle");
  });
});

describe("方向 3：重要纪念日主动提醒 + 长期关系阶段演进", () => {
  it("识别与今天匹配的重要日期（M月D日 / MM-DD / 每周X）并注入系统提示词", () => {
    const today = new Date(2026, 9, 6, 9, 30); // 2026-10-06 星期二
    const facts = [
      "她的生日是10月6日",
      "她喜欢喝热可可",
      "每周二下午有部门例会",
      "12月25日去旅行",
    ];
    const matched = findTodaySpecialDates(facts, today);
    expect(matched).toEqual(["她的生日是10月6日", "每周二下午有部门例会"]);

    const prompt = buildChatSystemPrompt(defaultSettingsFromEnv(), today, "你是 VOID", facts);
    expect(prompt).toContain("今日特别日子提醒");
    expect(prompt).toContain("她的生日是10月6日");
  });

  it("每日纪念日主动祝福防重：同一自然日只标记触发一次", () => {
    const mem: Record<string, string> = {};
    const fakeStorage = {
      getItem: (k: string) => mem[k] ?? null,
      setItem: (k: string, v: string) => {
        mem[k] = v;
      },
    };
    const d1 = new Date(2026, 9, 6, 10, 0);
    const d2 = new Date(2026, 9, 7, 10, 0);
    expect(hasGreetedSpecialDateToday(d1, fakeStorage)).toBe(false);
    markSpecialDateGreetedToday(d1, fakeStorage);
    expect(hasGreetedSpecialDateToday(d1, fakeStorage)).toBe(true);
    expect(hasGreetedSpecialDateToday(d2, fakeStorage)).toBe(false);
  });

  it("关系阶段从初识演进到深厚羁绊，提升空闲动作倍率并注入提示词", () => {
    expect(deriveRelationshipTier(NEUTRAL_RELATIONSHIP).tier).toBe("initial");
    expect(formatRelationshipTierForPrompt(NEUTRAL_RELATIONSHIP)).toBe("");

    const warming = deriveRelationshipTier({
      ...NEUTRAL_RELATIONSHIP,
      interactionCount: 5,
      familiarity: 0.15,
    });
    expect(warming.tier).toBe("warming");

    const attached = deriveRelationshipTier({
      ...NEUTRAL_RELATIONSHIP,
      familiarity: 0.8,
      relationalTrust: 0.75,
      attachment: 0.6,
      activeDays: 20,
      interactionCount: 60,
    });
    expect(attached.tier).toBe("attached");
    expect(attached.idleMotionMultiplier).toBeGreaterThan(1.3);

    setLatestRelationshipState({
      ...NEUTRAL_RELATIONSHIP,
      familiarity: 0.8,
      relationalTrust: 0.75,
      attachment: 0.6,
      activeDays: 20,
      interactionCount: 60,
    });
    try {
      const proactive = buildProactivePersona(defaultSettingsFromEnv(), new Date(), "你是 VOID");
      expect(proactive).toContain("深厚羁绊");
    } finally {
      setLatestRelationshipState(null);
    }
  });
});
