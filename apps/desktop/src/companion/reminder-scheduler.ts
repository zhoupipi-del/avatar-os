/**
 * reminder-scheduler —— 口语化「贴心小闹钟 / 定时提醒」闭环（方向 2）
 *
 * 1. 自然语言解析（parseNaturalReminder）：
 *    无需大模型配合也能直接听懂：
 *      - 相对时长："20分钟后提醒我把汤关火"、"半小时后喊我休息"、"10秒后提醒我测试"、"一小时后叫我拿快递"
 *      - 绝对时刻："下午3点半提醒我开周会"、"15:30提醒我交周报"、"晚上8点叫我运动"
 * 2. 大模型结构化提取兜底：若 LLM JSON 回复中带 `"reminder":{"delayMinutes":20,"text":"把汤关火"}` 一并识别。
 * 3. 本地持久化调度（ReminderScheduler）：
 *    提醒事项落盘 localStorage，即使中途重启客户端也不会丢；到点时主动走上前、开心挥手并朗读提醒。
 */

export interface ScheduledReminder {
  readonly id: string;
  readonly taskText: string;
  readonly createdAt: number;
  readonly triggerAt: number;
}

export interface ParsedReminder {
  readonly taskText: string;
  readonly delayMs: number;
  readonly triggerAt: number;
}

const CN_NUM: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
  半: 0.5,
};

function parseChineseOrArabicNumber(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const direct = Number(s);
  if (Number.isFinite(direct) && direct > 0) return direct;
  if (s === "半") return 0.5;
  if (s === "一刻" || s === "一刻钟") return 15;
  if (s === "十") return 10;
  if (s.length === 2 && s.startsWith("十") && CN_NUM[s[1]!] !== undefined) {
    return 10 + CN_NUM[s[1]!]!;
  }
  if (s.length === 2 && s.endsWith("十") && CN_NUM[s[0]!] !== undefined) {
    return CN_NUM[s[0]!]! * 10;
  }
  if (s.length === 3 && s[1] === "十" && CN_NUM[s[0]!] !== undefined && CN_NUM[s[2]!] !== undefined) {
    return CN_NUM[s[0]!]! * 10 + CN_NUM[s[2]!]!;
  }
  if (CN_NUM[s] !== undefined) return CN_NUM[s]!;
  return null;
}

function cleanTaskText(raw: string): string {
  return raw
    .replace(/^[，,、。\s]+/, "")
    .replace(/^(?:请|帮我|记得|要|去|把我|给我)+/, "")
    .replace(/^(?:提醒我|喊我|叫我|通知我|告诉我)+/, "")
    .replace(/^(?:去|要|记得)+/, "")
    .replace(/[。！!？?~～\s]+$/, "")
    .trim()
    .slice(0, 48);
}

/**
 * 从用户口语中解析定时提醒（如 "20分钟后提醒我把汤关火"、"下午3点半提醒我开周会"）。
 */
export function parseNaturalReminder(
  userText: string,
  now: Date = new Date(),
): ParsedReminder | null {
  const text = userText.trim();
  if (!text || !/(?:提醒|喊我|叫我|通知我|闹钟)/.test(text)) {
    return null;
  }

  // 1. 匹配相对时间："20分钟后提醒我..." / "半小时后叫我..." / "过10秒提醒我..."
  const relRe =
    /(?:过\s*)?([0-9]+(?:\.[0-9]+)?|[零一二两三四五六七八九十半]+)\s*(?:个?\s*(小时|钟头|分钟|分|秒钟|秒))\s*(?:后|之后|以后)?\s*(?:提醒我?|喊我|叫我|通知我)(.+)$/;
  const relMatch = relRe.exec(text);
  if (relMatch) {
    const num = parseChineseOrArabicNumber(relMatch[1]!);
    const unit = relMatch[2]!;
    const task = cleanTaskText(relMatch[3]!);
    if (num && num > 0 && task) {
      const mul =
        unit === "小时" || unit === "钟头"
          ? 3_600_000
          : unit === "秒" || unit === "秒钟"
            ? 1_000
            : 60_000;
      const delayMs = Math.max(3_000, Math.min(24 * 3_600_000, Math.round(num * mul)));
      return {
        taskText: task,
        delayMs,
        triggerAt: now.getTime() + delayMs,
      };
    }
  }

  // 2. 匹配绝对钟点："下午3点半提醒我开会" / "15:30提醒我交周报" / "晚上8点15分叫我运动"
  const clockRe =
    /(?:(今天|明天)?\s*(早上|上午|中午|下午|傍晚|晚上|今晚|夜里)?\s*)?([0-9]{1,2}|[零一二两三四五六七八九十]+)\s*(?:[:：点时]\s*([0-9]{1,2}|半|一刻|[零一二三四五六七八九十]+)?\s*分?)?\s*(?:提醒我?|喊我|叫我|通知我)(.+)$/;
  const clockMatch = clockRe.exec(text);
  if (clockMatch) {
    const dayWord = clockMatch[1] ?? "";
    const period = clockMatch[2] ?? "";
    const rawHour = parseChineseOrArabicNumber(clockMatch[3]!);
    const rawMinStr = clockMatch[4] ?? "";
    const task = cleanTaskText(clockMatch[5]!);
    if (rawHour !== null && rawHour >= 0 && rawHour <= 24 && task) {
      let hour = Math.floor(rawHour);
      let minute = 0;
      if (rawMinStr === "半") minute = 30;
      else if (rawMinStr === "一刻") minute = 15;
      else if (rawMinStr) {
        const m = parseChineseOrArabicNumber(rawMinStr);
        if (m !== null && m >= 0 && m < 60) minute = Math.floor(m);
      }
      if ((period === "下午" || period === "傍晚" || period === "晚上" || period === "今晚") && hour < 12) {
        hour += 12;
      } else if (period === "中午" && hour < 11) {
        hour += 12;
      }
      const target = new Date(now.getTime());
      target.setHours(hour, minute, 0, 0);
      if (dayWord === "明天" || target.getTime() <= now.getTime()) {
        target.setDate(target.getDate() + 1);
      }
      const delayMs = target.getTime() - now.getTime();
      if (delayMs > 0 && delayMs <= 48 * 3_600_000) {
        return {
          taskText: task,
          delayMs,
          triggerAt: target.getTime(),
        };
      }
    }
  }

  return null;
}

const STORAGE_KEY = "avataros:reminders:v1";
const MAX_OVERDUE_MS = 2 * 3_600_000;

export interface ReminderSchedulerOptions {
  readonly onTrigger?: (reminder: ScheduledReminder) => void;
  readonly now?: () => number;
  readonly storage?: Pick<Storage, "getItem" | "setItem"> | null;
  readonly checkIntervalMs?: number;
}

export class ReminderScheduler {
  private readonly now: () => number;
  private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;
  private readonly checkIntervalMs: number;
  private onTrigger?: (reminder: ScheduledReminder) => void;
  private items: ScheduledReminder[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly listeners = new Set<(list: readonly ScheduledReminder[]) => void>();
  private idSeq = 1;

  constructor(options: ReminderSchedulerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.storage =
      options.storage !== undefined
        ? options.storage
        : typeof window !== "undefined"
          ? window.localStorage
          : null;
    this.checkIntervalMs = options.checkIntervalMs ?? 1_000;
    this.onTrigger = options.onTrigger;
    this.load();
  }

  setTriggerHandler(handler: ((reminder: ScheduledReminder) => void) | undefined): void {
    this.onTrigger = handler;
  }

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.checkIntervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list(): readonly ScheduledReminder[] {
    return [...this.items].sort((a, b) => a.triggerAt - b.triggerAt);
  }

  subscribe(listener: (list: readonly ScheduledReminder[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 尝试从用户发言或大模型返回的 reminder 字段注册提醒；若已成功注册则返回该提醒。
   */
  scheduleFromTurn(
    userText: string,
    llmReminder?: { readonly delayMinutes: number; readonly text: string },
  ): ScheduledReminder | null {
    const nowMs = this.now();
    const parsed = parseNaturalReminder(userText, new Date(nowMs));
    if (parsed) {
      return this.schedule(parsed.taskText, parsed.delayMs);
    }
    if (llmReminder && llmReminder.text.trim() && llmReminder.delayMinutes > 0) {
      return this.schedule(llmReminder.text.trim(), Math.round(llmReminder.delayMinutes * 60_000));
    }
    return null;
  }

  schedule(taskText: string, delayMs: number): ScheduledReminder {
    const clean = taskText.trim().slice(0, 48) || "到时间啦";
    const nowMs = this.now();
    // 去重：若已有相同内容且触发时刻相差不到 60 秒的提醒，直接复用更新
    const targetAt = nowMs + Math.max(1_000, delayMs);
    const dupIdx = this.items.findIndex(
      (x) => x.taskText === clean && Math.abs(x.triggerAt - targetAt) < 60_000,
    );
    const item: ScheduledReminder = {
      id: dupIdx >= 0 ? this.items[dupIdx]!.id : `rem-${nowMs}-${this.idSeq++}`,
      taskText: clean,
      createdAt: nowMs,
      triggerAt: targetAt,
    };
    if (dupIdx >= 0) {
      this.items[dupIdx] = item;
    } else {
      this.items.push(item);
    }
    this.persist();
    this.notify();
    return item;
  }

  remove(id: string): void {
    const before = this.items.length;
    this.items = this.items.filter((x) => x.id !== id);
    if (this.items.length !== before) {
      this.persist();
      this.notify();
    }
  }

  tick(): ScheduledReminder[] {
    const nowMs = this.now();
    const due: ScheduledReminder[] = [];
    const remaining: ScheduledReminder[] = [];
    for (const item of this.items) {
      if (nowMs >= item.triggerAt) {
        if (nowMs - item.triggerAt <= MAX_OVERDUE_MS) {
          due.push(item);
        }
      } else {
        remaining.push(item);
      }
    }
    if (remaining.length !== this.items.length) {
      this.items = remaining;
      this.persist();
      this.notify();
    }
    for (const item of due) {
      try {
        this.onTrigger?.(item);
      } catch {
        // ignore handler error
      }
    }
    return due;
  }

  private load(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return;
      const arr = JSON.parse(raw) as ScheduledReminder[];
      if (Array.isArray(arr)) {
        const nowMs = this.now();
        this.items = arr.filter(
          (x) =>
            x &&
            typeof x.id === "string" &&
            typeof x.taskText === "string" &&
            Number.isFinite(x.triggerAt) &&
            nowMs - x.triggerAt <= MAX_OVERDUE_MS,
        );
      }
    } catch {
      this.items = [];
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(this.items));
    } catch {
      // ignore
    }
  }

  private notify(): void {
    const snapshot = this.list();
    this.listeners.forEach((fn) => {
      try {
        fn(snapshot);
      } catch {
        // ignore
      }
    });
  }
}

export const reminderScheduler = new ReminderScheduler();
