/**
 * date-and-relationship —— 重要纪念日主动守护 + 长期关系阶段外显（方向 3）
 *
 * 1. 纪念日与日程匹配：从长期记忆事实（memory_fact）中识别与「今天」匹配的生日、纪念日、固定星期日程，
 *    在系统提示词中重点高亮，并支持每日首次唤醒时主动送上专属祝福。
 * 2. 关系阶段外显：把内核 RelationshipState（relationalTrust / familiarity / attachment / activeDays）
 *    映射为 4 个有温度的关系阶段（初识 → 熟悉 → 默契 → 深厚羁绊），反哺对话语气与空闲动作亲密度。
 */

import type { RelationshipState } from "@avatar-os/runtime";

export type RelationshipTier = "initial" | "warming" | "familiar" | "attached";

export interface RelationshipTierInfo {
  readonly tier: RelationshipTier;
  readonly label: string;
  /** 注入提示词的相处语气指引 */
  readonly promptGuidance: string;
  /** 空闲招牌动作触发倍率（越熟越放松、越愿意做亲昵动作） */
  readonly idleMotionMultiplier: number;
}

const WEEKDAY_CHARS = ["日", "一", "二", "三", "四", "五", "六"] as const;

/**
 * 从事实文本列表中找出与 `now`（今天）匹配的重要日子或周期日程。
 * 支持：
 *  - "10月6日" / "10月06号" / "10-06" / "10/06"
 *  - "每周五..." / "星期三..."
 */
export function findTodaySpecialDates(
  facts: readonly string[],
  now: Date = new Date(),
): string[] {
  const m = now.getMonth() + 1;
  const d = now.getDate();
  const w = WEEKDAY_CHARS[now.getDay()];
  const wAlt = now.getDay() === 0 ? "天" : w;

  const mdPatterns = [
    // M月D日 / M月D号（允许前导 0）
    new RegExp(`(?:^|\\D)0?${m}\\s*月\\s*0?${d}\\s*[日号]`),
    // MM-DD 或 MM/DD（要求前后非数字，避免误匹配年份如 2026-10-06 中的片段以外的数字）
    new RegExp(`(?:^|[^0-9])0?${m}[-/.]0?${d}(?:$|[^0-9])`),
  ];
  const weekdayRe = new RegExp(`(?:每周|逢周|每个?星期)[${w}${wAlt}]`);

  const matched: string[] = [];
  for (const raw of facts) {
    const text = raw.trim();
    if (!text) continue;
    if (mdPatterns.some((re) => re.test(text)) || weekdayRe.test(text)) {
      matched.push(text);
    }
  }
  return matched;
}

/**
 * 为系统提示词生成今日特别日子提醒块；无匹配时返回空字符串。
 */
export function formatTodaySpecialDatesForPrompt(matchedDates: readonly string[]): string {
  if (matchedDates.length === 0) return "";
  return [
    "## 今日特别日子提醒（今天正好是以下日子，找合适时机自然地提起、祝福或提醒她）",
    ...matchedDates.map((t) => `- ${t}`),
  ].join("\n");
}

const GREETED_DATE_KEY = "avataros:special-date-greeted:v1";

/**
 * 检查今天是否已经发过纪念日主动祝福（每天最多主动提醒一次，不反复打扰）。
 */
export function hasGreetedSpecialDateToday(
  now: Date = new Date(),
  storage: Pick<Storage, "getItem"> | null = typeof window !== "undefined" ? window.localStorage : null,
): boolean {
  if (!storage) return false;
  const key = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  try {
    return storage.getItem(GREETED_DATE_KEY) === key;
  } catch {
    return false;
  }
}

export function markSpecialDateGreetedToday(
  now: Date = new Date(),
  storage: Pick<Storage, "setItem"> | null = typeof window !== "undefined" ? window.localStorage : null,
): void {
  if (!storage) return;
  const key = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  try {
    storage.setItem(GREETED_DATE_KEY, key);
  } catch {
    // ignore
  }
}

/**
 * 根据内核长期关系状态推导当前关系阶段。
 */
export function deriveRelationshipTier(
  state: RelationshipState | null | undefined,
): RelationshipTierInfo {
  if (!state) {
    return {
      tier: "initial",
      label: "初识",
      promptGuidance: "",
      idleMotionMultiplier: 1.0,
    };
  }

  // 综合熟悉度、长期信任与依恋（0 ~ 1）
  const score =
    state.familiarity * 0.45 +
    state.relationalTrust * 0.35 +
    state.attachment * 0.2;

  if (score >= 0.65 || (state.activeDays >= 14 && state.familiarity >= 0.5)) {
    return {
      tier: "attached",
      label: "深厚羁绊",
      promptGuidance:
        "你们已经相伴很久、彼此非常熟悉和信任（深厚羁绊阶段）：语气可以更亲昵、松弛、有默契，像最懂她的身边人。",
      idleMotionMultiplier: 1.5,
    };
  }

  if (score >= 0.35 || (state.activeDays >= 5 && state.familiarity >= 0.25)) {
    return {
      tier: "familiar",
      label: "默契熟稔",
      promptGuidance:
        "你们已经很熟了（默契阶段）：说话自然亲切，可以偶尔开个温和的小玩笑，自然接她的话茬。",
      idleMotionMultiplier: 1.25,
    };
  }

  if (score >= 0.1 || state.interactionCount >= 3) {
    return {
      tier: "warming",
      label: "逐渐熟悉",
      promptGuidance:
        "你们正在慢慢变熟（升温阶段）：语气温暖友好，耐心倾听她的日常。",
      idleMotionMultiplier: 1.1,
    };
  }

  return {
    tier: "initial",
    label: "初识",
    promptGuidance: "",
    idleMotionMultiplier: 1.0,
  };
}

/**
 * 生成注入提示词的关系阶段指引；全新中性状态返回空字符串（保持向后兼容）。
 */
export function formatRelationshipTierForPrompt(
  state: RelationshipState | null | undefined,
): string {
  const info = deriveRelationshipTier(state);
  if (!info.promptGuidance) return "";
  return `## 关系阶段（${info.label}）\n- ${info.promptGuidance}`;
}

/**
 * 全局只读缓存：订阅 kernelEventBus 的 RELATIONSHIP_STATE_CHANGED，供提示词与设置界面随时读取。
 */
let latestRelationshipState: RelationshipState | null = null;

export function setLatestRelationshipState(state: RelationshipState | null): void {
  latestRelationshipState = state;
}

export function getLatestRelationshipState(): RelationshipState | null {
  return latestRelationshipState;
}
