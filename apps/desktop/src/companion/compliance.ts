/**
 * 合规辅助：落实《人工智能拟人化互动服务管理暂行办法》（2026 年 7 月 15 日施行）
 * 的三项要求：
 *   1. 首次使用提示（明示 AI 身份 + 记忆只存本机、可随时删除）
 *   2. 连续使用 2 小时提醒（防沉迷 / 健康提示）
 *   3. 退出入口（随时可退出）
 *
 * 本模块只放纯逻辑与常量，不持有任何 React 状态；UI 在 CompanionSettingsPanel 内消费。
 */

/** 法规名称（用户要求逐字引用） */
export const REGULATION_NAME = "人工智能拟人化互动服务管理暂行办法";

/** 法规施行日期（用户要求逐字引用） */
export const REGULATION_EFFECTIVE_DATE = "2026 年 7 月 15 日";

const FIRST_USE_KEY = "avataros:compliance:firstuse:seen";

/** 是否已看过"首次使用提示"（看过后不再弹） */
export function hasSeenFirstUseHint(): boolean {
  try {
    return localStorage.getItem(FIRST_USE_KEY) === "1";
  } catch {
    return false;
  }
}

/** 标记"首次使用提示"已看过 */
export function markFirstUseHintSeen(): void {
  try {
    localStorage.setItem(FIRST_USE_KEY, "1");
  } catch {
    /* 隐私模式 / 存储不可用时静默降级 */
  }
}

/** 连续使用时长阈值：2 小时（毫秒） */
export const LONG_SESSION_THRESHOLD_MS = 2 * 60 * 60 * 1000;

/**
 * 累计"连续"使用时长计时器。
 * - 仅在页面前台（document 可见）累加；切到后台 / 锁屏时冻结。
 * - 跨过阈值时触发一次 onThreshold 回调（之后需手动 reset 才会再次触发）。
 * 仅在浏览器运行时使用（依赖 window / document）。
 */
export class SessionTimer {
  private accumMs = 0;
  private lastTick = 0;
  private running = false;
  private handle: number | null = null;
  private fired = false;
  private readonly thresholdMs: number;

  constructor(
    private readonly onThreshold: () => void,
    thresholdMs: number = LONG_SESSION_THRESHOLD_MS,
  ) {
    this.thresholdMs = thresholdMs;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastTick = Date.now();
    this.handle = window.setInterval(() => this.tick(), 60_000);
    document.addEventListener("visibilitychange", this.onVisibility);
    this.onVisibility();
  }

  private onVisibility = (): void => {
    if (document.hidden) {
      this.tick(); // 切后台先结算已累加部分
    } else {
      this.lastTick = Date.now(); // 回到前台从当前时刻继续
    }
  };

  private tick(): void {
    if (document.hidden) return; // 后台不累计
    const now = Date.now();
    this.accumMs += now - this.lastTick;
    this.lastTick = now;
    if (!this.fired && this.accumMs >= this.thresholdMs) {
      this.fired = true;
      this.onThreshold();
    }
  }

  /** 重置累计（用户看过提醒后重新计时） */
  reset(): void {
    this.accumMs = 0;
    this.fired = false;
    this.lastTick = Date.now();
  }

  stop(): void {
    this.running = false;
    if (this.handle !== null) window.clearInterval(this.handle);
    this.handle = null;
    document.removeEventListener("visibilitychange", this.onVisibility);
  }

  get elapsedMs(): number {
    return this.accumMs;
  }
}
