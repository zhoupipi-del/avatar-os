/**
 * vad-listener —— 免按键语音唤醒 / 常驻轻听模式（方向 3）
 *
 * 1. VadStateMachine：带迟滞阈值（Hysteresis）与最短持续时间（minSpeechMs）的人声活动状态机，
 *    过滤键盘敲击等瞬态噪声，连续人声达标才触发 onSpeechStart，静音满 maxSilenceMs 自动触发 onSpeechEnd。
 * 2. 回声防自激（isSuppressed）：当 VOID 自身正在说话或播音时自动抑制，绝不把自己的声音当成用户说话。
 * 3. 默认关闭，仅在用户在 ⚙ 设置里打开「免按键语音唤醒」时才请求麦克风常驻监听。
 */

export function computeRmsEnergy(samples: ArrayLike<number>): number {
  const len = samples.length;
  if (len === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / len);
}

export interface VadStateMachineOptions {
  /** 判定开口的能量阈值（默认 0.035） */
  readonly speechThreshold?: number;
  /** 判定说完收尾的静音阈值（默认 0.018，低于 speechThreshold 形成迟滞防抖） */
  readonly silenceThreshold?: number;
  /** 连续高于阈值多久才算真正开口（默认 240ms，过滤敲键盘/轻咳） */
  readonly minSpeechMs?: number;
  /** 开口后连续静音多久算说完一句（默认 900ms） */
  readonly maxSilenceMs?: number;
  /** 单句最长录音保护（默认 15000ms） */
  readonly maxUtteranceMs?: number;
  /** 自身正在播音/忙碌时返回 true，抑制唤醒 */
  readonly isSuppressed?: () => boolean;
  readonly onSpeechStart?: () => void;
  readonly onSpeechEnd?: () => void;
}

export class VadStateMachine {
  private readonly speechThreshold: number;
  private readonly silenceThreshold: number;
  private readonly minSpeechMs: number;
  private readonly maxSilenceMs: number;
  private readonly maxUtteranceMs: number;
  private readonly isSuppressed: () => boolean;
  private readonly onSpeechStart?: () => void;
  private readonly onSpeechEnd?: () => void;

  private speaking = false;
  private voiceAccumMs = 0;
  private silenceAccumMs = 0;
  private utteranceElapsedMs = 0;

  constructor(options: VadStateMachineOptions = {}) {
    this.speechThreshold = options.speechThreshold ?? 0.035;
    this.silenceThreshold = options.silenceThreshold ?? 0.018;
    this.minSpeechMs = options.minSpeechMs ?? 240;
    this.maxSilenceMs = options.maxSilenceMs ?? 900;
    this.maxUtteranceMs = options.maxUtteranceMs ?? 15_000;
    this.isSuppressed = options.isSuppressed ?? (() => false);
    this.onSpeechStart = options.onSpeechStart;
    this.onSpeechEnd = options.onSpeechEnd;
  }

  isSpeaking(): boolean {
    return this.speaking;
  }

  reset(): void {
    this.speaking = false;
    this.voiceAccumMs = 0;
    this.silenceAccumMs = 0;
    this.utteranceElapsedMs = 0;
  }

  /** 输入一帧的 RMS 能量与时间步长（ms） */
  step(rms: number, dtMs: number): void {
    const dt = Math.max(0, dtMs);
    if (this.isSuppressed()) {
      if (this.speaking) {
        this.reset();
        this.onSpeechEnd?.();
      } else {
        this.reset();
      }
      return;
    }

    if (!this.speaking) {
      if (rms >= this.speechThreshold) {
        this.voiceAccumMs += dt;
        if (this.voiceAccumMs >= this.minSpeechMs) {
          this.speaking = true;
          this.silenceAccumMs = 0;
          this.utteranceElapsedMs = this.voiceAccumMs;
          this.onSpeechStart?.();
        }
      } else {
        this.voiceAccumMs = 0;
      }
      return;
    }

    this.utteranceElapsedMs += dt;
    if (this.utteranceElapsedMs >= this.maxUtteranceMs) {
      this.reset();
      this.onSpeechEnd?.();
      return;
    }

    if (rms < this.silenceThreshold) {
      this.silenceAccumMs += dt;
      if (this.silenceAccumMs >= this.maxSilenceMs) {
        this.reset();
        this.onSpeechEnd?.();
      }
    } else {
      this.silenceAccumMs = 0;
    }
  }
}

const VAD_ENABLED_KEY = "avataros:handsfree-vad:v1";

export function isHandsFreeVadEnabled(
  storage: Pick<Storage, "getItem"> | null = typeof window !== "undefined" ? window.localStorage : null,
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(VAD_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

export function setHandsFreeVadEnabled(
  enabled: boolean,
  storage: Pick<Storage, "setItem" | "removeItem"> | null = typeof window !== "undefined"
    ? window.localStorage
    : null,
): void {
  if (!storage) return;
  try {
    if (enabled) storage.setItem(VAD_ENABLED_KEY, "1");
    else storage.removeItem(VAD_ENABLED_KEY);
  } catch {
    // ignore
  }
}

export interface VadWakeListenerOptions extends VadStateMachineOptions {
  readonly tickMs?: number;
}

export class VadWakeListener {
  private readonly fsm: VadStateMachine;
  private readonly tickMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private active = false;

  constructor(options: VadWakeListenerOptions = {}) {
    this.fsm = new VadStateMachine(options);
    this.tickMs = options.tickMs ?? 60;
  }

  isActive(): boolean {
    return this.active;
  }

  async start(): Promise<boolean> {
    if (this.active) return true;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      return false;
    }
    const w = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    const Ctor = w.AudioContext ?? w.webkitAudioContext;
    if (!Ctor) return false;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const ctx = new Ctor();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);

      this.stream = stream;
      this.audioCtx = ctx;
      this.analyser = analyser;
      this.active = true;
      this.fsm.reset();

      const buf = new Float32Array(analyser.fftSize);
      this.timer = setInterval(() => {
        if (!this.analyser) return;
        this.analyser.getFloatTimeDomainData(buf);
        const rms = computeRmsEnergy(buf);
        this.fsm.step(rms, this.tickMs);
      }, this.tickMs);
      return true;
    } catch {
      this.stop();
      return false;
    }
  }

  stop(): void {
    this.active = false;
    this.fsm.reset();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.analyser) {
      try {
        this.analyser.disconnect();
      } catch {
        // ignore
      }
      this.analyser = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }
}
