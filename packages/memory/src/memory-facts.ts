/**
 * memory-facts —— 长期记忆事实的纯函数层（无副作用，可单测）
 *
 * 大模型从聊天里提炼出"关于她的事"，按固定分类落下。本模块只负责：
 *  - 固定分类常量（LLM 必须输出其中之一）
 *  - 文本清洗 / 敏感信息兜底过滤
 *  - 30 天淡出判定
 *  - 去重合并（冲突更新）+ 上限裁剪（≤50 条）
 *
 * 不含任何 I/O，所有函数都是纯函数，便于单测与复用。
 */

/** 固定分类：LLM 提取时必须落到其中之一（非法值归为 other） */
export type FactCategory =
  | "name" // 她/身边人的名字
  | "preference" // 喜好 / 讨厌
  | "schedule" // 作息 / 日程
  | "people" // 重要的人 / 关系
  | "work" // 工作 / 学业 / 项目
  | "health" // 健康 / 情绪
  | "event" // 重要的事 / 约定
  | "other"; // 其他明确说的事

export const FACT_CATEGORIES: readonly FactCategory[] = [
  "name",
  "preference",
  "schedule",
  "people",
  "work",
  "health",
  "event",
  "other",
] as const;

/** 持久化的事实记录（与 storage-adapter 的 MemoryFactRecord 对齐） */
export interface MemoryFact {
  id: number;
  category: FactCategory;
  text: string;
  sourceAt: number;
  updatedAt: number;
}

const FADE_DAYS = 30;
export const MAX_FACTS = 50;
const MAX_TEXT_LENGTH = 200;

/**
 * 敏感信息兜底关键词（程序关键词，不依赖模型判断）。
 * 命中任何一条的事实一律不记——这是最后一道防线，宁可漏记也不记敏感。
 */
const SENSITIVE_KEYWORDS: readonly string[] = [
  "密码",
  "password",
  "身份证",
  "银行卡",
  "卡号",
  "验证码",
  "token",
  "secret",
  "私钥",
  "支付密码",
  "otp",
  "家庭住址",
  "住址",
  "社保",
  "护照",
];

/** 清洗：去首尾空白、合并中间空白、超长截断。 */
export function normalizeFactText(text: string): string {
  const cleaned = text.trim().replace(/\s+/g, " ");
  return cleaned.slice(0, MAX_TEXT_LENGTH);
}

/** 淡出判定：超过 fadeDays 天未确认的事实视为"淡出"（默认 30 天）。 */
export function isFaded(updatedAt: number, now: number = Date.now(), fadeDays: number = FADE_DAYS): boolean {
  return now - updatedAt > fadeDays * 24 * 3600 * 1000;
}

/** 敏感信息兜底：命中关键词即判为敏感（大小写不敏感）。 */
export function containsSensitive(text: string): boolean {
  const lower = text.toLowerCase();
  return SENSITIVE_KEYWORDS.some((k) => lower.includes(k.toLowerCase()));
}

/** 规范化去重键（分类 + 清洗后文本，忽略大小写）。 */
function factKey(category: string, text: string): string {
  return `${category}::${normalizeFactText(text).toLowerCase()}`;
}

/**
 * 合并事实：把 incoming 并入 existing。
 * 去重键 = (category, 清洗文本)；冲突时取较大的 updatedAt（最近确认优先）。
 */
export function mergeFacts(existing: readonly MemoryFact[], incoming: readonly MemoryFact[]): MemoryFact[] {
  const map = new Map<string, MemoryFact>();
  for (const f of existing) map.set(factKey(f.category, f.text), f);
  for (const f of incoming) {
    const key = factKey(f.category, f.text);
    const prev = map.get(key);
    if (prev) {
      map.set(key, { ...prev, updatedAt: Math.max(prev.updatedAt, f.updatedAt) });
    } else {
      map.set(key, f);
    }
  }
  return [...map.values()];
}

/** 上限裁剪：超过 cap 条时保留 updatedAt 最新的（默认 50 条）。 */
export function enforceCap(facts: readonly MemoryFact[], cap: number = MAX_FACTS): MemoryFact[] {
  if (facts.length <= cap) return [...facts];
  return [...facts].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, cap);
}

/**
 * 把 LLM 的原始提取结果规范化为可落盘的 MemoryFact。
 * 返回 null 表示应丢弃：文本为空 或 命中敏感词。
 * 非法分类归为 other；id 置 0（由存储层分配）。
 */
export function normalizeIncomingFact(
  raw: { category?: string; text?: string },
  now: number = Date.now(),
): MemoryFact | null {
  const category = (FACT_CATEGORIES.includes(raw.category as FactCategory) ? raw.category : "other") as FactCategory;
  const text = normalizeFactText(raw.text ?? "");
  if (!text) return null;
  if (containsSensitive(text)) return null;
  return { id: 0, category, text, sourceAt: now, updatedAt: now };
}
