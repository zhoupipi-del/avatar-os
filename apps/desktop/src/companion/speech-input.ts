/**
 * speech-input —— 双向语音闭环：「开口即打断 + 语音转文字」（方向 2）
 *
 * 1. CloudAsrClient：OpenAI 兼容 POST {baseUrl}/audio/transcriptions
 *    （默认硅基流动 FunAudioLLM/SenseVoiceSmall，可复用已填写的硅基流动语音 Key）。
 * 2. BrowserSpeechRecognizer：封装 Web Speech API（SpeechRecognition / webkitSpeechRecognition），
 *    免 Key 开箱即用，支持实时中间结果回显。
 * 3. CompanionSpeechInput：统一门面。
 *    - 按下开始说话的瞬间自动调用 onInterrupt() 打断 VOID 正在进行的朗读/思考；
 *    - 优先使用云端 SenseVoice（若配置了语音 Key 且录音器可用），否则/失败时平滑走浏览器语音识别。
 *    - 全依赖可注入，Node 单测可 100% 覆盖。
 */

import { VOICE_DEFAULTS, type CompanionSettings } from "./companion-settings";

export const ASR_DEFAULTS = {
  baseUrl: VOICE_DEFAULTS.baseUrl,
  model: "FunAudioLLM/SenseVoiceSmall",
} as const;

export type SpeechInputState = "idle" | "listening" | "transcribing";

export interface CloudAsrOptions {
  readonly baseUrl?: string;
  readonly apiKey: string;
  readonly model?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

function joinUrl(base: string, path: string): string {
  return `${base.trim().replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export class CloudAsrClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: CloudAsrOptions) {
    this.baseUrl = options.baseUrl?.trim() || ASR_DEFAULTS.baseUrl;
    this.apiKey = options.apiKey.trim();
    this.model = options.model?.trim() || ASR_DEFAULTS.model;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  async transcribe(audioBlob: Blob, signal?: AbortSignal): Promise<string> {
    if (!this.apiKey) throw new Error("未配置语音识别 API Key");
    if (audioBlob.size === 0) throw new Error("未录到声音");
    signal?.throwIfAborted();

    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort);

    try {
      const form = new FormData();
      const ext = audioBlob.type.includes("wav") ? "wav" : audioBlob.type.includes("mp4") ? "m4a" : "webm";
      form.append("file", audioBlob, `speech.${ext}`);
      form.append("model", this.model);

      const res = await this.fetchImpl(joinUrl(this.baseUrl, "audio/transcriptions"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: form,
        signal: controller.signal,
      });

      const raw = await res.text();
      if (!res.ok) {
        throw new Error(`语音识别失败（HTTP ${res.status}）${raw ? `：${raw.slice(0, 80)}` : ""}`);
      }
      let parsed: { text?: unknown };
      try {
        parsed = JSON.parse(raw) as { text?: unknown };
      } catch {
        throw new Error("语音识别返回格式无效");
      }
      const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
      return text;
    } finally {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

/** 最小化的浏览器 SpeechRecognition 抽象（方便测试注入） */
export interface SpeechRecognizerLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

/** 最小化的麦克风录音会话抽象（MediaRecorder 封装，方便测试注入） */
export interface AudioRecorderSession {
  /** 结束录音并返回音频 Blob */
  stop(): Promise<Blob>;
  /** 取消录音并释放麦克风流 */
  cancel(): void;
}

export interface SpeechInputCallbacks {
  readonly onInterim?: (text: string) => void;
  readonly onFinal?: (text: string) => void;
  readonly onError?: (message: string) => void;
  readonly onStateChange?: (state: SpeechInputState) => void;
}

export interface CompanionSpeechInputDeps {
  readonly getSettings: () => Pick<
    CompanionSettings,
    "voiceApiKey" | "voiceBaseUrl" | "cloudApiKey" | "cloudBaseUrl"
  >;
  /** 用户开口瞬间触发：用于立即打断 VOID 正在进行的回复或朗读 */
  readonly onInterrupt?: () => void;
  readonly fetchImpl?: typeof fetch;
  readonly createRecognizer?: () => SpeechRecognizerLike | null;
  readonly startRecorder?: () => Promise<AudioRecorderSession>;
}

/** 从陪伴设置里提取可用于硅基流动 ASR 的 Key 与 BaseUrl */
export function resolveAsrCredentials(
  s: Pick<CompanionSettings, "voiceApiKey" | "voiceBaseUrl" | "cloudApiKey" | "cloudBaseUrl">,
): { apiKey: string; baseUrl: string } | null {
  if (s.voiceApiKey.trim()) {
    return {
      apiKey: s.voiceApiKey.trim(),
      baseUrl: s.voiceBaseUrl.trim() || ASR_DEFAULTS.baseUrl,
    };
  }
  if (s.cloudApiKey.trim() && /siliconflow/i.test(s.cloudBaseUrl)) {
    return {
      apiKey: s.cloudApiKey.trim(),
      baseUrl: s.cloudBaseUrl.trim() || ASR_DEFAULTS.baseUrl,
    };
  }
  return null;
}

function defaultCreateRecognizer(): SpeechRecognizerLike | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognizerLike;
    webkitSpeechRecognition?: new () => SpeechRecognizerLike;
  };
  const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return Ctor ? new Ctor() : null;
}

async function defaultStartRecorder(): Promise<AudioRecorderSession> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    throw new Error("当前环境不支持麦克风录音");
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const chunks: BlobPart[] = [];
  const recorder = new MediaRecorder(stream);
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };
  recorder.start();
  const stopTracks = () => stream.getTracks().forEach((t) => t.stop());
  return {
    stop: () =>
      new Promise<Blob>((resolve) => {
        recorder.onstop = () => {
          stopTracks();
          resolve(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }));
        };
        if (recorder.state !== "inactive") recorder.stop();
        else {
          stopTracks();
          resolve(new Blob(chunks, { type: "audio/webm" }));
        }
      }),
    cancel: () => {
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        // ignore
      }
      stopTracks();
    },
  };
}

export class CompanionSpeechInput {
  private state: SpeechInputState = "idle";
  private seq = 0;
  private activeRecognizer: SpeechRecognizerLike | null = null;
  private activeRecorder: AudioRecorderSession | null = null;
  private activeAbort: AbortController | null = null;
  private callbacks: SpeechInputCallbacks = {};

  constructor(private readonly deps: CompanionSpeechInputDeps) {}

  getState(): SpeechInputState {
    return this.state;
  }

  /**
   * 切换语音输入：空闲时开始听（并立即打断当前说话）；正在听时结束并转写发送。
   */
  async toggle(callbacks: SpeechInputCallbacks = {}): Promise<void> {
    if (this.state === "listening") {
      await this.stop();
      return;
    }
    if (this.state === "transcribing") {
      this.cancel();
      return;
    }
    await this.start(callbacks);
  }

  async start(callbacks: SpeechInputCallbacks = {}): Promise<boolean> {
    this.cancel();
    const mySeq = ++this.seq;
    this.callbacks = callbacks;

    // 核心体验：用户按下语音键开口的瞬间，立即打断 VOID 正在进行的朗读与思考
    this.deps.onInterrupt?.();

    const creds = resolveAsrCredentials(this.deps.getSettings());
    const startRecorder = this.deps.startRecorder ?? defaultStartRecorder;

    // 1. 优先尝试麦克风录音 + 云端 SenseVoice ASR（识别率高且不受系统 WebSpeech 限制）
    if (creds) {
      try {
        const session = await startRecorder();
        if (mySeq !== this.seq) {
          session.cancel();
          return false;
        }
        this.activeRecorder = session;
        this.setState("listening");
        return true;
      } catch {
        // 录音启动失败时尝试降级到浏览器原生识别
      }
    }

    // 2. 降级使用浏览器原生 SpeechRecognition / webkitSpeechRecognition
    const recognizer = (this.deps.createRecognizer ?? defaultCreateRecognizer)();
    if (!recognizer) {
      this.callbacks.onError?.(
        creds ? "无法访问麦克风，请检查系统麦克风权限" : "未配置语音 Key，且当前环境不支持浏览器语音识别",
      );
      this.setState("idle");
      return false;
    }

    this.activeRecognizer = recognizer;
    recognizer.lang = "zh-CN";
    recognizer.interimResults = true;
    recognizer.continuous = false;

    let latestTranscript = "";
    recognizer.onresult = (event) => {
      if (mySeq !== this.seq) return;
      let combined = "";
      let isFinal = false;
      for (let i = 0; i < event.results.length; i++) {
        const res = event.results[i];
        if (res?.[0]?.transcript) {
          combined += res[0].transcript;
        }
        if (res?.isFinal) isFinal = true;
      }
      latestTranscript = combined.trim();
      if (latestTranscript) {
        if (isFinal) {
          this.activeRecognizer = null;
          this.setState("idle");
          this.callbacks.onFinal?.(latestTranscript);
        } else {
          this.callbacks.onInterim?.(latestTranscript);
        }
      }
    };

    recognizer.onerror = (event) => {
      if (mySeq !== this.seq) return;
      this.activeRecognizer = null;
      this.setState("idle");
      if (event.error !== "aborted" && event.error !== "no-speech") {
        this.callbacks.onError?.(`语音识别出错（${event.error ?? "未知错误"}）`);
      }
    };

    recognizer.onend = () => {
      if (mySeq !== this.seq) return;
      const hadRecognizer = this.activeRecognizer !== null;
      this.activeRecognizer = null;
      if (hadRecognizer) {
        this.setState("idle");
        if (latestTranscript) {
          this.callbacks.onFinal?.(latestTranscript);
        }
      }
    };

    try {
      recognizer.start();
      this.setState("listening");
      return true;
    } catch {
      this.activeRecognizer = null;
      this.setState("idle");
      this.callbacks.onError?.("无法启动语音识别");
      return false;
    }
  }

  /** 结束说话并提交转写 */
  async stop(): Promise<void> {
    if (this.state !== "listening") return;
    const mySeq = this.seq;

    if (this.activeRecorder) {
      const recorder = this.activeRecorder;
      this.activeRecorder = null;
      this.setState("transcribing");
      const abort = new AbortController();
      this.activeAbort = abort;
      try {
        const blob = await recorder.stop();
        if (mySeq !== this.seq) return;
        const creds = resolveAsrCredentials(this.deps.getSettings());
        if (!creds) throw new Error("未配置语音识别 Key");
        const client = new CloudAsrClient({
          baseUrl: creds.baseUrl,
          apiKey: creds.apiKey,
          fetchImpl: this.deps.fetchImpl,
        });
        const text = await client.transcribe(blob, abort.signal);
        if (mySeq !== this.seq) return;
        this.setState("idle");
        if (text) {
          this.callbacks.onFinal?.(text);
        }
      } catch (err) {
        if (mySeq !== this.seq) return;
        this.setState("idle");
        this.callbacks.onError?.(err instanceof Error ? err.message : String(err));
      } finally {
        if (this.activeAbort === abort) this.activeAbort = null;
      }
      return;
    }

    if (this.activeRecognizer) {
      try {
        this.activeRecognizer.stop();
      } catch {
        this.activeRecognizer = null;
        this.setState("idle");
      }
    }
  }

  cancel(): void {
    this.seq += 1;
    this.activeAbort?.abort();
    this.activeAbort = null;
    if (this.activeRecorder) {
      this.activeRecorder.cancel();
      this.activeRecorder = null;
    }
    if (this.activeRecognizer) {
      try {
        this.activeRecognizer.abort();
      } catch {
        // ignore
      }
      this.activeRecognizer = null;
    }
    if (this.state !== "idle") {
      this.setState("idle");
    }
  }

  private setState(next: SpeechInputState): void {
    this.state = next;
    this.callbacks.onStateChange?.(next);
  }
}
