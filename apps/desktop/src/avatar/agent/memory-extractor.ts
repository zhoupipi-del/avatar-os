/**
 * MemoryExtractor —— 长期记忆提取器（需求 1b）
 *
 * 从多轮对话里"提炼关于她的事"，落盘到 memory_fact 表。
 *  - 触发：攒够 minTurns 轮（默认 6），或空闲 idleMs（默认 3 分钟）后自动后台触发；
 *  - 方式：把最近对话交给 LLM，要求只输出固定分类的 JSON；
 *  - 兜底：每条事实经 memoryStore.saveFact 再次清洗（敏感词拦截 / 分类归一 / 冲突更新）；
 *  - 上限：每轮提取后 pruneFacts(50)，保证全局 ≤ 50 条；
 *  - 衰减：30 天未确认的事实由 listActiveFacts 在注入对话时自动排除（memory-facts.isFaded）；
 *  - 失败静默：LLM 不可用 / 输出无法解析 / 网络抖动 → 全部吞掉，绝不阻塞对话，下次再试。
 *
 * 提取器不持有对话状态，只读取 getTranscript() 提供的最近若干轮。
 */

import type { ConversationTurn } from "./conversation-memory";
import type { LlmProvider } from "./llm-provider";
import { memoryStore, FACT_CATEGORIES, type MemoryStore, type FactCategory } from "@avatar-os/memory";

/** 提取系统提示词：只输出 JSON，按固定 8 类归类，每条事实一句话。 */
export const MEMORY_EXTRACT_SYSTEM_PROMPT = `你负责从对话里提取"关于用户本人"的长期记忆事实。
只提取用户**明确说出的**事实，不要推断、不要编造、不要记录观点评价。
每条事实归到一个固定分类，只输出一个 JSON 对象，不要输出任何 JSON 以外的文字或代码围栏。

分类只能是以下之一：
- name（她或身边人的名字）
- preference（喜好 / 讨厌）
- schedule（作息 / 日程）
- people（重要的人 / 关系）
- work（工作 / 学业 / 项目）
- health（健康 / 情绪）
- event（重要的事 / 约定）
- other（其他明确说出的事）

JSON 格式：
{
  "facts": [
    { "category": "name", "text": "她叫小林" },
    { "category": "preference", "text": "她喜欢喝美式咖啡" }
  ]
}

要求：
- text 简洁，一句话，不超过 40 个字；
- 一条事实一个对象，不要合并；
- 如果用户没说出任何可记的事实，输出 { "facts": [] }；
- 绝对不要记录密码、身份证、银行卡、验证码、家庭住址等敏感信息。`;

export interface MemoryExtractorOptions {
  /** 长期记忆落盘目标（默认全局 memoryStore） */
  readonly memory?: MemoryStore;
  /** 取当前 LLM provider（用户设置可能随时切换） */
  readonly getProvider: () => LlmProvider | null;
  /** 取最近对话轮次（用于提炼） */
  readonly getTranscript: () => ConversationTurn[];
  /** 达到多少轮触发提取，默认 6 */
  readonly minTurns?: number;
  /** 空闲多少毫秒触发提取，默认 3 分钟 */
  readonly idleMs?: number;
}

const DEFAULT_MIN_TURNS = 6;
const DEFAULT_IDLE_MS = 3 * 60 * 1000;
const BUFFER_CAP = 24;

export class MemoryExtractor {
  private readonly memory: MemoryStore;
  private readonly getProvider: () => LlmProvider | null;
  private readonly getTranscript: () => ConversationTurn[];
  private readonly minTurns: number;
  private readonly idleMs: number;

  private buffer: ConversationTurn[] = [];
  private lastExtractAt = 0;
  private running = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: MemoryExtractorOptions) {
    this.memory = options.memory ?? memoryStore;
    this.getProvider = options.getProvider;
    this.getTranscript = options.getTranscript;
    this.minTurns = Math.max(1, options.minTurns ?? DEFAULT_MIN_TURNS);
    this.idleMs = Math.max(1000, options.idleMs ?? DEFAULT_IDLE_MS);
  }

  /** 每发生一轮对话（user 或 assistant）调用一次。达到阈值即后台触发提取（不阻塞）。 */
  noteTurn(turn: ConversationTurn): void {
    this.buffer.push(turn);
    if (this.buffer.length > BUFFER_CAP) {
      this.buffer = this.buffer.slice(-BUFFER_CAP);
    }
    this.maybeExtract(false, Date.now());
    this.scheduleIdle();
  }

  /** 供测试 / 手动触发：立即执行一次提取（可 await）。 */
  async forceExtract(): Promise<void> {
    await this.extractTranscript(Date.now());
  }

  /** 组件卸载时调用：清掉空闲定时器，避免悬空触发。 */
  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.buffer = [];
  }

  private scheduleIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.maybeExtract(true, Date.now());
    }, this.idleMs);
  }

  private maybeExtract(allowIdle: boolean, now: number): void {
    const idleEnough =
      allowIdle && this.buffer.length > 0 && now - this.lastExtractAt >= this.idleMs;
    if (this.buffer.length >= this.minTurns || idleEnough) {
      void this.extractTranscript(now);
    }
  }

  private async extractTranscript(now: number): Promise<void> {
    if (this.running) return;
    const provider = this.getProvider();
    // 内容取自真实最近对话（getTranscript），buffer 仅用于触发阈值判断
    const turns = this.getTranscript();
    if (!provider || turns.length === 0) return;

    this.running = true;
    this.lastExtractAt = now;
    const transcript = turns
      .map((t) => `${t.role === "user" ? "她" : "VOID"}：${t.text}`)
      .join("\n");

    try {
      const raw = await provider.complete(MEMORY_EXTRACT_SYSTEM_PROMPT, transcript, undefined, undefined);
      const facts = parseFacts(raw);
      for (const f of facts) {
        // 敏感词 / 分类归一 / 冲突更新 全在 saveFact 内兜底处理
        await this.memory.saveFact(f.category, f.text, now);
      }
      // 硬上限：保证全局 ≤ 50 条（保留最近确认的）
      await this.memory.pruneFacts(50);
    } catch {
      // 失败静默：LLM 不可用 / 输出无法解析 / 网络抖动 → 吞掉，下次再试
    } finally {
      this.running = false;
      // 提取完清空缓冲，避免重复提炼；下一轮对话重新攒
      this.buffer = [];
    }
  }
}

interface RawFact {
  category?: string;
  text?: string;
}

/** 从 LLM 原始输出里抠出事实数组（兼容 {facts:[...]} 与 [...]，容错 JSON 外包裹文字）。
 *  注意：这里不能用 brain 的 extractFirstJsonObject——它遇到数组里多个对象会在第一个
 *  `}` 处提前截断，导致只拿到第一条。改为取「第一个 {」到「最后一个 }」之间的完整 JSON。 */
function parseFacts(raw: string): Array<{ category: FactCategory; text: string }> {
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first < 0 || last <= first) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(first, last + 1));
  } catch {
    return [];
  }
  const arr: RawFact[] = Array.isArray(parsed)
    ? (parsed as RawFact[])
    : Array.isArray((parsed as { facts?: RawFact[] }).facts)
      ? (parsed as { facts: RawFact[] }).facts
      : [];
  const out: Array<{ category: FactCategory; text: string }> = [];
  for (const item of arr) {
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!text) continue;
    const category = FACT_CATEGORIES.includes(item.category as FactCategory)
      ? (item.category as FactCategory)
      : "other";
    out.push({ category, text });
  }
  return out;
}
