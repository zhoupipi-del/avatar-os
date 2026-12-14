export type AgentEmotionType =
  | "neutral"
  | "happy"
  | "sad"
  | "thinking"
  | "curious"
  | "tired";

export type AgentIntentType =
  | "IDLE"
  | "GREET"
  | "GREET_ALT"
  | "PEEK"
  | "THINKING"
  | "HAPPY_IDLE"
  | "SAD_BODY"
  | "BOUNCE_HAPPY"
  | "SPEAK"
  | "LISTEN"
  | "COMFORT"
  | "NONE";

export interface AgentEmotion {
  readonly type: AgentEmotionType;
  readonly intensity: number;
}

export interface AgentIntent {
  readonly type: AgentIntentType;
  readonly intensity: number;
}

export interface AgentBrainInput {
  readonly text: string;
  readonly now?: number;
  readonly signal?: AbortSignal;
  /** 可选：附带给多模态视觉模型的图片 Data URL（如 data:image/jpeg;base64,...） */
  readonly imageDataUrl?: string;
}

export interface AgentBrainOutput {
  readonly speech: string;
  readonly intent: AgentIntent;
  readonly emotion: AgentEmotion;
  /** 可选：招牌动作 id（如 HEART）。身体有这个动作时优先播放它，代替 intent 的动作 */
  readonly motion?: string;
}

export interface AgentBrain {
  think(input: AgentBrainInput): Promise<AgentBrainOutput>;
}

export interface AgentBodyBridge {
  /** Execute a reply as one speech performance, synchronized with playback. */
  perform?(output: AgentBrainOutput): void;
  speakText(text: string): void;
  playIntent(intent: AgentIntent): void;
  setEmotion(emotion: AgentEmotion): void;
  /** 播放招牌动作；身体没有这个动作返回 false（此时改播 intent 的动作） */
  playMotion?(motionId: string): boolean;
  /** 进入 / 退出"思考中"（等待大脑回复期间），可选 */
  setThinking?(thinking: boolean): void;
  stop?(): void;
}

export const DEFAULT_AGENT_OUTPUT: AgentBrainOutput = {
  speech: "我在。",
  intent: {
    type: "NONE",
    intensity: 0,
  },
  emotion: {
    type: "neutral",
    intensity: 0,
  },
};

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.max(0, Math.min(1, value));
}

export function normalizeAgentIntent(
  value: unknown,
): AgentIntent {
  if (!value || typeof value !== "object") {
    return DEFAULT_AGENT_OUTPUT.intent;
  }

  const record = value as Record<string, unknown>;
  const rawType = String(record.type ?? "NONE").toUpperCase();

  const allowed = new Set<AgentIntentType>([
    "IDLE",
    "GREET",
    "GREET_ALT",
    "PEEK",
    "THINKING",
    "HAPPY_IDLE",
    "SAD_BODY",
    "BOUNCE_HAPPY",
    "SPEAK",
    "LISTEN",
    "COMFORT",
    "NONE",
  ]);

  const type = allowed.has(rawType as AgentIntentType)
    ? (rawType as AgentIntentType)
    : "NONE";

  return {
    type,
    intensity: clamp01(Number(record.intensity ?? 0.6)),
  };
}

export function normalizeAgentEmotion(
  value: unknown,
): AgentEmotion {
  if (!value || typeof value !== "object") {
    return DEFAULT_AGENT_OUTPUT.emotion;
  }

  const record = value as Record<string, unknown>;
  const rawType = String(record.type ?? "neutral").toLowerCase();

  const allowed = new Set<AgentEmotionType>([
    "neutral",
    "happy",
    "sad",
    "thinking",
    "curious",
    "tired",
  ]);

  const type = allowed.has(rawType as AgentEmotionType)
    ? (rawType as AgentEmotionType)
    : "neutral";

  return {
    type,
    intensity: clamp01(Number(record.intensity ?? 0.4)),
  };
}
