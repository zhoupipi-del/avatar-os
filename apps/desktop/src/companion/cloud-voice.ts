/**
 * cloud-voice —— 用「你的声音」朗读
 *
 * 1. CloudTtsClient：OpenAI 兼容 POST {baseUrl}/audio/speech（默认硅基流动 CosyVoice2），返回音频 Blob。
 * 2. uploadVoiceSample：上传 8–10 秒单人参考音频 + 对应文字，换回克隆声音 uri（speech:...）。
 * 3. CompanionVoice：朗读门面。配置了克隆声音就云端合成，否则 / 失败时退回系统语音（BrowserTts）。
 *    嘴型在音频真正开始播放时才启动（onStart），播完收嘴（onEnd）——云端合成有网络延迟，
 *    若照旧"先动嘴"会出现张嘴 1–2 秒后才出声。
 *
 * 只依赖注入的 fetch / Audio 工厂，Node 测试可完整覆盖。
 */

import type { BrowserTtsController } from "../avatar/agent/browser-tts-controller";
import { isCloneVoiceReady, type CompanionSettings } from "./companion-settings";

type VoiceConfig = Pick<CompanionSettings, "voiceMode" | "voiceBaseUrl" | "voiceApiKey" | "voiceModel" | "voiceId">;

export class VoiceRequestError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "VoiceRequestError";
  }
}

function joinUrl(base: string, path: string): string {
  return `${base.trim().replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

/**
 * 分句切分（流式/流水线 TTS 预合成用）：
 * 对较长回复（≥ 20 字）按句末标点（。！？!?；;\n）切分为短句，首句可控制在 6~18 字内优先合成出声，
 * 后续分句在播放首句的同时后台并行预合成，大幅降低首字出声延迟（TTFB）。
 */
export function splitSpeechIntoClauses(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length < 20) return [trimmed];

  const rawParts = trimmed
    .split(/(?<=[。！？!?；;\n]+)/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (rawParts.length <= 1) {
    // 若整段话没有句号但很长且有逗号，在第一个合适逗号处切两段
    const commaIdx = trimmed.slice(6, 24).search(/[，,]/);
    if (commaIdx >= 0) {
      const splitAt = 6 + commaIdx + 1;
      const first = trimmed.slice(0, splitAt).trim();
      const rest = trimmed.slice(splitAt).trim();
      if (first && rest) return [first, rest];
    }
    return [trimmed];
  }

  // 合并过短的碎片（< 4 字）到相邻分句，最多切成 4 段避免并发过多
  const merged: string[] = [];
  for (const part of rawParts) {
    if (merged.length > 0 && (part.length < 4 || merged.length >= 4)) {
      merged[merged.length - 1] += part;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

/** HTTP 错误 → 给人看的中文提示 */
export function describeVoiceHttpError(status: number, body: string): string {
  const detail = body.replace(/\s+/g, " ").trim().slice(0, 120);
  switch (status) {
    case 400:
      return `请求被拒绝（HTTP 400）：${detail || "检查模型名 / 音色是否正确"}`;
    case 401:
    case 403:
      return `语音 API Key 无效或无权限（HTTP ${status}）`;
    case 402:
      return "语音服务余额不足（HTTP 402）";
    case 404:
      return "语音接口地址或模型不存在（HTTP 404）";
    case 429:
      return "请求太频繁或额度用完（HTTP 429）";
    default:
      return `语音服务出错（HTTP ${status}）${detail ? `：${detail}` : ""}`;
  }
}

export interface CloudTtsClientOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly voice: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export class CloudTtsClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: CloudTtsClientOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 30000;
  }

  async synthesize(text: string, opts: { speed?: number; signal?: AbortSignal } = {}): Promise<Blob> {
    opts.signal?.throwIfAborted();
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), this.timeoutMs);
    const onOuterAbort = () => controller.abort();
    opts.signal?.addEventListener("abort", onOuterAbort);
    try {
      const res = await this.fetchImpl(joinUrl(this.options.baseUrl, "audio/speech"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.options.apiKey.trim()}`,
        },
        body: JSON.stringify({
          model: this.options.model.trim(),
          input: text,
          voice: this.options.voice.trim(),
          response_format: "mp3",
          speed: clamp(opts.speed ?? 1, 0.25, 4),
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new VoiceRequestError(describeVoiceHttpError(res.status, await safeText(res)), res.status);
      }
      const blob = await res.blob();
      controller.signal.throwIfAborted();
      if (blob.size === 0) throw new VoiceRequestError("语音服务返回了空音频");
      // 有的服务把错误以 200 + JSON 返回
      if (/json/i.test(blob.type)) {
        throw new VoiceRequestError(`语音服务返回的不是音频：${(await blob.text()).slice(0, 120)}`);
      }
      return blob.type ? blob : new Blob([await blob.arrayBuffer()], { type: "audio/mpeg" });
    } finally {
      globalThis.clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onOuterAbort);
    }
  }
}

export interface UploadVoiceSampleOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  /** 音色名（只保留字母数字 - _） */
  readonly name: string;
  /** 参考音频里说的话，逐字 */
  readonly transcript: string;
  readonly file: Blob;
  readonly fileName?: string;
  readonly fetchImpl?: typeof fetch;
}

/** 音色名只允许字母、数字、- 和 _；中文名转成默认名，避免服务端拒绝 */
export function sanitizeVoiceName(name: string): string {
  const cleaned = name.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return cleaned || "my-voice";
}

/** 上传参考音频（multipart），返回克隆声音 uri（speech:...） */
export async function uploadVoiceSample(opts: UploadVoiceSampleOptions): Promise<string> {
  if (!opts.apiKey.trim()) throw new VoiceRequestError("请先填写语音 API Key");
  if (!opts.transcript.trim()) throw new VoiceRequestError("请填写样本里说的话（要和录音逐字一致）");
  if (opts.file.size > 10 * 1024 * 1024) throw new VoiceRequestError("音频文件太大，请截取 8–10 秒（小于 30 秒）");

  const form = new FormData();
  form.append("model", opts.model.trim());
  form.append("customName", sanitizeVoiceName(opts.name));
  form.append("text", opts.transcript.trim());
  form.append("file", opts.file, opts.fileName ?? "sample.mp3");

  const fetchImpl = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const res = await fetchImpl(joinUrl(opts.baseUrl, "uploads/audio/voice"), {
    method: "POST",
    headers: { Authorization: `Bearer ${opts.apiKey.trim()}` },
    body: form,
  });
  const body = await safeText(res);
  if (!res.ok) throw new VoiceRequestError(describeVoiceHttpError(res.status, body), res.status);
  let uri: unknown;
  try {
    uri = (JSON.parse(body) as { uri?: unknown }).uri;
  } catch {
    uri = undefined;
  }
  if (typeof uri !== "string" || !uri.trim()) {
    throw new VoiceRequestError(`上传成功但没拿到音色 uri：${body.slice(0, 120)}`);
  }
  return uri.trim();
}

/** 最小音频播放接口（浏览器 HTMLAudioElement 满足它；测试里可替换） */
export interface PlayableAudio {
  volume: number;
  play(): Promise<void>;
  pause(): void;
  addEventListener(type: "playing" | "ended" | "error", listener: () => void, options?: { once?: boolean }): void;
}

export interface CompanionVoiceDeps {
  readonly browserTts: BrowserTtsController;
  readonly getSettings: () => VoiceConfig;
  readonly fetchImpl?: typeof fetch;
  readonly createAudio?: (url: string) => PlayableAudio;
  readonly createObjectUrl?: (blob: Blob) => string;
  readonly revokeObjectUrl?: (url: string) => void;
}

export interface SpeakCallbacks {
  /** 声音真正开始时（启动嘴型） */
  readonly onStart?: () => void;
  /** Audio or system speech ended, failed, or was cancelled. */
  readonly onEnd?: () => void;
}

export type VoiceSource = "system" | "clone" | "clone-fallback" | "muted";

export interface CompanionVoiceStatus {
  readonly lastSource: VoiceSource | null;
  readonly lastError: string | null;
}

export class CompanionVoice {
  private seq = 0;
  private abort: AbortController | null = null;
  private audio: PlayableAudio | null = null;
  private url: string | null = null;
  private status: CompanionVoiceStatus = { lastSource: null, lastError: null };
  /** 振幅口型用：当前播放的 AnalyserNode（每句话换新 audio 元素，复用单例 AudioContext） */
  private analyser: AnalyserNode | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private audioCtx: AudioContext | null = null;
  private audioPlaying = false;
  private callbacks: SpeakCallbacks | null = null;
  /** 流式首句预热缓存：LLM 还在生成后半段时提前合成首句音频，speak() 时直接命中零重复请求 */
  private readonly prefetchCache = new Map<string, { promise: Promise<Blob>; at: number }>();

  constructor(private readonly deps: CompanionVoiceDeps) {}

  getStatus(): CompanionVoiceStatus {
    return this.status;
  }

  /**
   * 预热合成单个短分句（供流式 LLM 输出中途调用）。
   * 若后续 30 秒内 speak() 用到相同分句，将直接复用此 Promise，把端到端首字出声延迟压到最低。
   */
  prefetch(clauseText: string): Promise<Blob> | null {
    const clause = clauseText.trim();
    const tts = this.deps.browserTts;
    if (!clause || !tts.getStatus().enabled) return null;
    const settings = this.deps.getSettings();
    if (!isCloneVoiceReady(settings)) return null;
    const params = tts.getVoiceParams();
    const key = `${settings.voiceId}|${params.rate}|${clause}`;
    const existing = this.prefetchCache.get(key);
    if (existing && Date.now() - existing.at < 30_000) {
      return existing.promise;
    }
    const client = new CloudTtsClient({
      baseUrl: settings.voiceBaseUrl,
      apiKey: settings.voiceApiKey,
      model: settings.voiceModel,
      voice: settings.voiceId,
      fetchImpl: this.deps.fetchImpl,
    });
    const promise = client.synthesize(clause, { speed: params.rate });
    promise.catch(() => {
      if (this.prefetchCache.get(key)?.promise === promise) {
        this.prefetchCache.delete(key);
      }
    });
    this.prefetchCache.set(key, { promise, at: Date.now() });
    return promise;
  }

  /**
   * 当流式文本中已经出现第一个完整分句（≥4 字且带句末标点）时，立即在后台预热首句 TTS。
   */
  prefetchFirstClauseFromStream(partialSpeech: string): boolean {
    const trimmed = partialSpeech.trim();
    if (!trimmed) return false;
    const match = /^([^。！？!?；;\n]{4,}[。！？!?；;\n]+)/.exec(trimmed);
    if (match?.[1]) {
      return this.prefetch(match[1].trim()) !== null;
    }
    return false;
  }

  /** 朗读一句话。总是 resolve，不抛错；失败时退回系统语音。 */
  async speak(text: string, cb: SpeakCallbacks = {}): Promise<VoiceSource> {
    const content = text.trim();
    this.cancel();
    const mySeq = this.seq;
    this.callbacks = cb;
    const tts = this.deps.browserTts;

    // TTS 总开关关闭：不出声，嘴型照常（与原行为一致）
    if (!content || !tts.getStatus().enabled) {
      cb.onStart?.();
      return this.setSource("muted", null);
    }

    const settings = this.deps.getSettings();
    if (!isCloneVoiceReady(settings)) {
      return this.speakSystem(content, cb, mySeq, "system", null);
    }

    const params = tts.getVoiceParams();
    const abort = new AbortController();
    this.abort = abort;
    try {
      const client = new CloudTtsClient({
        baseUrl: settings.voiceBaseUrl,
        apiKey: settings.voiceApiKey,
        model: settings.voiceModel,
        voice: settings.voiceId,
        fetchImpl: this.deps.fetchImpl,
      });
      const clauses = splitSpeechIntoClauses(content);
      // 多分句流水线预合成：若流式阶段已通过 prefetch() 预热过首句，直接命中缓存 Promise，零重复请求
      const blobTasks = clauses.map((clause) => {
        const cacheKey = `${settings.voiceId}|${params.rate}|${clause.trim()}`;
        const cached = this.prefetchCache.get(cacheKey);
        if (cached && Date.now() - cached.at < 30_000) {
          this.prefetchCache.delete(cacheKey);
          return cached.promise;
        }
        const p = client.synthesize(clause, { speed: params.rate, signal: abort.signal });
        p.catch(() => {});
        return p;
      });

      const firstBlob = await blobTasks[0]!;
      if (mySeq !== this.seq) return this.status.lastSource ?? "clone";

      let started = false;
      const playSegment = (index: number, blob: Blob): Promise<void> => {
        return new Promise<void>((resolve, reject) => {
          if (mySeq !== this.seq) {
            resolve();
            return;
          }
          this.releaseAudio();
          const url = (this.deps.createObjectUrl ?? ((b) => URL.createObjectURL(b)))(blob);
          const audio = (this.deps.createAudio ?? ((u) => new Audio(u) as unknown as PlayableAudio))(url);
          audio.volume = clamp(params.volume, 0, 1);
          this.audio = audio;
          this.url = url;
          this.attachAudioAnalysis(audio);

          audio.addEventListener("playing", () => {
            if (mySeq !== this.seq) return;
            this.audioPlaying = true;
            this.resumeAudioCtx();
            if (!started) {
              started = true;
              cb.onStart?.();
            }
          });
          audio.addEventListener("ended", () => {
            if (mySeq !== this.seq) return;
            const nextTask = blobTasks[index + 1];
            if (!nextTask) {
              this.seq += 1;
              this.audioPlaying = false;
              this.releaseAudio();
              this.callbacks = null;
              cb.onEnd?.();
              return;
            }
            void nextTask
              .then((nextBlob) => playSegment(index + 1, nextBlob))
              .catch(() => {
                if (mySeq !== this.seq) return;
                this.seq += 1;
                this.audioPlaying = false;
                this.releaseAudio();
                this.callbacks = null;
                cb.onEnd?.();
              });
          }, { once: true });
          audio.addEventListener("error", () => {
            if (mySeq !== this.seq) return;
            this.seq += 1;
            this.releaseAudio();
            this.callbacks = null;
            this.setSource("clone", "音频播放失败");
            cb.onEnd?.();
          }, { once: true });

          audio.play().then(resolve, reject);
        });
      };

      await playSegment(0, firstBlob);
      if (mySeq !== this.seq) return this.status.lastSource ?? "clone";
      return this.setSource("clone", null);
    } catch (error) {
      if (mySeq !== this.seq) return this.status.lastSource ?? "clone";
      this.audioPlaying = false;
      this.releaseAudio();
      const message = error instanceof Error ? error.message : String(error);
      console.warn("[CompanionVoice] clone voice failed, falling back to system voice:", message);
      return this.speakSystem(content, cb, mySeq, "clone-fallback", message);
    }
  }

  /** 试听：直接用当前设置合成一句，失败时抛出可读错误（设置面板用） */
  async preview(text: string): Promise<void> {
    const settings = this.deps.getSettings();
    if (!isCloneVoiceReady({ ...settings, voiceMode: "clone" })) {
      throw new VoiceRequestError("请先填写语音 API Key 和音色");
    }
    this.cancel();
    const mySeq = this.seq;
    const abort = new AbortController();
    this.abort = abort;
    const blob = await new CloudTtsClient({
      baseUrl: settings.voiceBaseUrl,
      apiKey: settings.voiceApiKey,
      model: settings.voiceModel,
      voice: settings.voiceId,
      fetchImpl: this.deps.fetchImpl,
    }).synthesize(text, { speed: this.deps.browserTts.getVoiceParams().rate, signal: abort.signal });
    if (mySeq !== this.seq) return;
    const url = (this.deps.createObjectUrl ?? ((b) => URL.createObjectURL(b)))(blob);
    const audio = (this.deps.createAudio ?? ((u) => new Audio(u) as unknown as PlayableAudio))(url);
    audio.volume = clamp(this.deps.browserTts.getVoiceParams().volume, 0, 1);
    this.audio = audio;
    this.url = url;
    this.attachAudioAnalysis(audio);
    this.audioPlaying = true;
    this.resumeAudioCtx();
    const release = () => { if (mySeq === this.seq) this.releaseAudio(); };
    audio.addEventListener("ended", release, { once: true });
    audio.addEventListener("error", release, { once: true });
    await audio.play();
  }

  cancel(): void {
    this.seq += 1;
    this.abort?.abort();
    this.abort = null;
    this.releaseAudio();
    this.deps.browserTts.cancel();
    const callbacks = this.callbacks;
    this.callbacks = null;
    callbacks?.onEnd?.();
  }

  dispose(): void {
    this.cancel();
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }

  private releaseAudio(): void {
    if (this.audio) {
      try {
        this.audio.pause();
      } catch {
        // ignore
      }
      this.audio = null;
    }
    if (this.url) {
      (this.deps.revokeObjectUrl ?? ((u) => URL.revokeObjectURL(u)))(this.url);
      this.url = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }
    if (this.analyser) {
      try {
        this.analyser.disconnect();
      } catch {
        // ignore
      }
      this.analyser = null;
    }
    this.audioPlaying = false;
  }

  /** 把 HTMLAudioElement 接入 WebAudio，暴露实时频谱供口型驱动读取（复用持久 AudioContext，避免句柄泄漏） */
  private attachAudioAnalysis(audio: PlayableAudio): void {
    try {
      const el = audio as unknown as HTMLAudioElement;
      if (!el || typeof el.play !== "function") return;
      const w = window as unknown as {
        AudioContext?: typeof AudioContext;
        webkitAudioContext?: typeof AudioContext;
      };
      const Ctor = w.AudioContext ?? w.webkitAudioContext;
      if (!Ctor) return;
      if (!this.audioCtx || this.audioCtx.state === "closed") {
        this.audioCtx = new Ctor();
      }
      const src = this.audioCtx.createMediaElementSource(el);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.6;
      src.connect(analyser);
      analyser.connect(this.audioCtx.destination);
      this.sourceNode = src;
      this.analyser = analyser;
    } catch {
      // 环境不支持 WebAudio 时忽略，口型回落文本节奏
      this.sourceNode = null;
      this.analyser = null;
    }
  }

  private resumeAudioCtx(): void {
    if (this.audioCtx && this.audioCtx.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }
  }

  /** 供振幅口型驱动读取的频谱源；无则 null */
  getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  /** 克隆声音正在播放且频谱源可用时为 true */
  isAudioActive(): boolean {
    return this.analyser !== null && this.audioPlaying && this.audioCtx?.state === "running";
  }

  isAudioPlaying(): boolean {
    return this.audioPlaying;
  }

  private speakSystem(
    text: string, callbacks: SpeakCallbacks, sequence: number,
    source: VoiceSource, error: string | null,
  ): VoiceSource {
    const accepted = this.deps.browserTts.speak(text, {
      onStart: () => { if (sequence === this.seq) callbacks.onStart?.(); },
      onEnd: () => {
        if (sequence !== this.seq) return;
        this.callbacks = null;
        callbacks.onEnd?.();
      },
    });
    if (!accepted) {
      callbacks.onStart?.();
      return this.setSource("muted", error);
    }
    return this.setSource(source, error);
  }

  private setSource(source: VoiceSource, error: string | null): VoiceSource {
    this.status = { lastSource: source, lastError: error };
    return source;
  }
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}
