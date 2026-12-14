/**
 * desktop-context —— 轻量「在场共情」与「音乐律动」感知（方向 1 & 方向 4）
 *
 * 1. 前台窗口脱敏分类：把原生窗口标题映射为安全的活动类别（写代码 / 写文档 / 看视频 / 听歌 / 玩游戏等），
 *    遇到隐私关键词（密码、支付、银行、无痕浏览等）立即丢弃，绝不把原始私密标题喂给大模型。
 * 2. 背景音乐识别：从音乐播放器窗口标题（如 "晴天 - 周杰伦 - 网易云音乐"）提取正在播放的曲目，
 *    当仅显示播放器名（暂停/主页）时视为未播放。
 * 3. 空闲音乐律动（AmbientRhythmDriver）：检测到正在听歌且小人处于安静待机时，
 *    产出柔和的头部节拍微摆（headTilt 度），不打扰她、只默默陪她听歌。
 */

import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "../platform/is-tauri";

export type ActivityCategory =
  | "coding"
  | "writing"
  | "design"
  | "video"
  | "music"
  | "gaming"
  | "browsing";

export interface ActivityClassification {
  readonly category: ActivityCategory;
  /** 简短中文标签，如 "写文档/办公" */
  readonly label: string;
  /** 给提示词用的自然描述，如 "正在写文档或处理办公事务" */
  readonly promptHint: string;
}

export interface MusicTrackInfo {
  readonly playing: boolean;
  readonly player: string;
  /** 曲目与歌手，如 "晴天 - 周杰伦" */
  readonly track: string;
}

export interface DesktopContextSnapshot {
  readonly activity: ActivityClassification | null;
  /** 当前同类活动已持续的分钟数 */
  readonly continuousMinutes: number;
  readonly music: MusicTrackInfo | null;
  readonly updatedAt: number;
}

export interface RawDesktopSample {
  readonly foregroundTitle?: string | null;
  readonly musicTitle?: string | null;
}

/** 隐私与敏感窗口关键词：命中任意一个即完全忽略该窗口 */
const PRIVACY_BLOCK_RE =
  /密码|口令|银行|网银|支付宝|微信支付|转账|账单|身份证|社保|医保|病历|隐私|无痕|InPrivate|Incognito|1Password|Bitwarden|KeePass|LastPass|Authenticator/i;

/** 系统壳或自身窗口：不计入活动 */
const IGNORE_WINDOW_RE =
  /^(AvatarOS|AvatarOS Kernel|Program Manager|Windows 输入体验|任务切换|Task Switching|桌面|Default IME)$/i;

const RULES: ReadonlyArray<{
  readonly category: ActivityCategory;
  readonly label: string;
  readonly promptHint: string;
  readonly pattern: RegExp;
}> = [
  {
    category: "coding",
    label: "写代码",
    promptHint: "正在写代码或处理技术工作",
    pattern:
      /Visual Studio Code|VS Code|Cursor|WebStorm|IntelliJ|PyCharm|Goland|CLion|RustRover|Neovim|Vim|GitHub|GitLab|Windows PowerShell|Command Prompt|终端|Terminal|iTerm|Docker/i,
  },
  {
    category: "writing",
    label: "写文档/办公",
    promptHint: "正在写文档或处理办公事务",
    pattern:
      /Microsoft Word|WPS|Excel|PowerPoint|Notion|飞书|Lark|语雀|Obsidian|Typora|记事本|Notepad|OneNote|石墨文档|腾讯文档|印象笔记/i,
  },
  {
    category: "design",
    label: "做设计/创作",
    promptHint: "正在做设计或创作",
    pattern:
      /Figma|Photoshop|Illustrator|After Effects|Premiere|剪映|CapCut|Blender|VRoid|Live2D|Aseprite|SAI|Clip Studio/i,
  },
  {
    category: "video",
    label: "看视频",
    promptHint: "正在看视频或追剧放松",
    pattern:
      /哔哩哔哩|bilibili|YouTube|爱奇艺|腾讯视频|优酷|芒果TV|Netflix|Disney\+|PotPlayer|VLC|IINA|弹幕/i,
  },
  {
    category: "music",
    label: "听歌",
    promptHint: "正在听音乐",
    pattern:
      /网易云音乐|QQ音乐|酷狗音乐|汽水音乐|Spotify|Apple Music|foobar2000|MusicBee|洛雪音乐/i,
  },
  {
    category: "gaming",
    label: "玩游戏",
    promptHint: "正在玩游戏放松",
    pattern:
      /Steam|原神|Genshin|星穹铁道|绝区零|英雄联盟|League of Legends|Valorant|无畏契约|Minecraft|黑神话|鸣潮|守望先锋|Apex|动森/i,
  },
  {
    category: "browsing",
    label: "浏览网页",
    promptHint: "正在浏览网页",
    pattern: /Google Chrome|Microsoft Edge|Mozilla Firefox|Arc|Brave|Safari|Vivaldi/i,
  },
];

/**
 * 把原始前台窗口标题脱敏归类；含隐私词或无法识别时返回 null（绝不泄露原始窗口名）。
 */
export function classifyForegroundWindow(rawTitle: string | null | undefined): ActivityClassification | null {
  const title = (rawTitle ?? "").trim();
  if (!title || IGNORE_WINDOW_RE.test(title) || PRIVACY_BLOCK_RE.test(title)) {
    return null;
  }
  for (const rule of RULES) {
    if (rule.pattern.test(title)) {
      return {
        category: rule.category,
        label: rule.label,
        promptHint: rule.promptHint,
      };
    }
  }
  return null;
}

const KNOWN_PLAYERS = [
  "网易云音乐",
  "QQ音乐",
  "酷狗音乐",
  "汽水音乐",
  "Spotify",
  "Apple Music",
  "foobar2000",
  "MusicBee",
] as const;

const IDLE_MUSIC_TITLES = new Set([
  "网易云音乐",
  "QQ音乐",
  "酷狗音乐",
  "汽水音乐",
  "Spotify",
  "Spotify Free",
  "Spotify Premium",
  "Apple Music",
  "foobar2000",
  "MusicBee",
]);

/**
 * 从播放器窗口标题解析当前播放曲目。
 * 例如 "晴天 - 周杰伦 - 网易云音乐" → { playing: true, player: "网易云音乐", track: "晴天 - 周杰伦" }
 */
export function parseMusicWindowTitle(rawTitle: string | null | undefined): MusicTrackInfo | null {
  const title = (rawTitle ?? "").trim();
  if (!title || IDLE_MUSIC_TITLES.has(title) || PRIVACY_BLOCK_RE.test(title)) {
    return null;
  }
  for (const player of KNOWN_PLAYERS) {
    if (!title.includes(player)) continue;
    // 剥离尾部 " - 网易云音乐" 或头部 "QQ音乐 - "
    const suffixRe = new RegExp(`\\s*[-—|]\\s*${player}.*$`, "i");
    const prefixRe = new RegExp(`^${player}\\s*[-—|]\\s*`, "i");
    const track = title.replace(suffixRe, "").replace(prefixRe, "").trim().slice(0, 60);
    if (!track || IDLE_MUSIC_TITLES.has(track)) return null;
    return {
      playing: true,
      player,
      track,
    };
  }
  return null;
}

/**
 * 生成注入系统提示词的在场感知描述（无有效感知或关闭开关时返回空字符串）。
 */
export function formatDesktopContextForPrompt(snapshot: DesktopContextSnapshot | null): string {
  if (!snapshot) return "";
  const parts: string[] = [];
  if (snapshot.activity) {
    const dur =
      snapshot.continuousMinutes >= 15
        ? `（已连续约 ${snapshot.continuousMinutes} 分钟）`
        : "";
    parts.push(`她当前${snapshot.activity.promptHint}${dur}`);
  }
  if (snapshot.music?.playing) {
    parts.push(`背景正在用${snapshot.music.player}听《${snapshot.music.track}》`);
  }
  if (parts.length === 0) return "";
  return [
    "## 在场轻感知（仅供参考，自然共情即可，不要像监控一样每句都报出来）",
    `- ${parts.join("；")}。`,
  ].join("\n");
}

/**
 * 音乐律动共享总线：供渲染帧循环读取，无 React 重渲染开销。
 */
export const ambientRhythmBus = {
  /** 是否正在随音乐律动 */
  active: false,
  /** 当前曲目名（调试或悬停用） */
  track: null as string | null,
};

/**
 * 空闲音乐律动驱动器：在检测到播放音乐时，产出平滑的头部左右微倾角（度）与呼吸律动，
 * 停止播放或进入说话/忙碌状态时平滑归零。
 */
export class AmbientRhythmDriver {
  private phase = 0;
  private weight = 0;
  private readonly bpm: number;

  constructor(bpm = 96) {
    this.bpm = Math.max(40, Math.min(180, bpm));
  }

  /**
   * 每帧更新，返回应叠加到 headTilt 的角度（度，范围约 -4° ~ +4°）。
   */
  update(active: boolean, deltaSec: number): number {
    const dt = Number.isFinite(deltaSec) && deltaSec > 0 ? Math.min(deltaSec, 0.2) : 0;
    const target = active ? 1 : 0;
    // 平滑淡入淡出（约 0.6s 过渡），避免突兀扭头
    this.weight += (target - this.weight) * Math.min(1, dt * 4);
    if (this.weight < 0.005) {
      this.weight = 0;
      return 0;
    }
    const beatsPerSec = this.bpm / 60;
    this.phase = (this.phase + dt * beatsPerSec * Math.PI) % (Math.PI * 4);
    // 主节拍左右轻摆 + 二倍频微点头感
    const sway = Math.sin(this.phase) * 3.6 + Math.sin(this.phase * 2) * 0.9;
    return sway * this.weight;
  }

  getWeight(): number {
    return this.weight;
  }
}

export interface DesktopContextMonitorOptions {
  readonly sampleImpl?: () => Promise<RawDesktopSample>;
  readonly isEnabled?: () => boolean;
  readonly now?: () => number;
  readonly intervalMs?: number;
}

async function defaultTauriSample(): Promise<RawDesktopSample> {
  if (!isTauri()) return { foregroundTitle: "", musicTitle: null };
  try {
    return await invoke<RawDesktopSample>("get_desktop_context");
  } catch {
    return { foregroundTitle: "", musicTitle: null };
  }
}

export class DesktopContextMonitor {
  private readonly sampleImpl: () => Promise<RawDesktopSample>;
  private readonly isEnabled: () => boolean;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private categorySince: { category: ActivityCategory; since: number } | null = null;
  private latest: DesktopContextSnapshot | null = null;

  constructor(options: DesktopContextMonitorOptions = {}) {
    this.sampleImpl = options.sampleImpl ?? defaultTauriSample;
    this.isEnabled = options.isEnabled ?? (() => true);
    this.now = options.now ?? (() => Date.now());
    this.intervalMs = options.intervalMs ?? 10_000;
  }

  start(): void {
    if (this.timer) return;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.latest = null;
    ambientRhythmBus.active = false;
    ambientRhythmBus.track = null;
  }

  getSnapshot(): DesktopContextSnapshot | null {
    if (!this.isEnabled()) return null;
    return this.latest;
  }

  async poll(): Promise<DesktopContextSnapshot | null> {
    if (!this.isEnabled()) {
      this.latest = null;
      ambientRhythmBus.active = false;
      ambientRhythmBus.track = null;
      return null;
    }
    const raw = await this.sampleImpl();
    const now = this.now();
    const activity = classifyForegroundWindow(raw.foregroundTitle);
    const music =
      parseMusicWindowTitle(raw.musicTitle) ??
      parseMusicWindowTitle(raw.foregroundTitle);

    let continuousMinutes = 0;
    if (activity) {
      if (this.categorySince?.category === activity.category) {
        continuousMinutes = Math.max(0, Math.round((now - this.categorySince.since) / 60_000));
      } else {
        this.categorySince = { category: activity.category, since: now };
        continuousMinutes = 0;
      }
    } else {
      this.categorySince = null;
    }

    this.latest = {
      activity,
      continuousMinutes,
      music,
      updatedAt: now,
    };

    ambientRhythmBus.active = Boolean(music?.playing);
    ambientRhythmBus.track = music?.track ?? null;
    return this.latest;
  }
}

export const desktopContextMonitor = new DesktopContextMonitor();
