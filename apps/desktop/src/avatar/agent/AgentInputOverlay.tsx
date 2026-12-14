import { useEffect, useRef, useState, type ReactNode } from "react";

export interface AgentInputOverlayProps {
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly onSubmit: (text: string) => Promise<void> | void;
  readonly onInterrupt?: () => void;
  readonly busy?: boolean;
  /** 输入框左侧的附加按钮（如设置） */
  readonly leading?: ReactNode;
  /** 输入框获得焦点 / 有未发送的文字 / 正在发送或录音时为 true（外层据此保持输入栏不隐藏） */
  readonly onActiveChange?: (active: boolean) => void;
  /** 语音输入：点击开始说话（同时自动打断上一轮），再点结束并发送 */
  readonly onToggleVoice?: () => void;
  readonly voiceState?: "idle" | "listening" | "transcribing";
  /** 实时语音识别出的临时文本（自动填入输入框预览） */
  readonly interimVoiceText?: string;
  /** 多模态看图：选择或粘贴图片附件 */
  readonly onAttachImage?: (file: File) => void;
  readonly hasImageAttachment?: boolean;
  /** 一键截屏给她看 */
  readonly onCaptureScreen?: () => void;
}

export function AgentInputOverlay({
  disabled = false,
  placeholder = "和 VOID 说句话",
  onSubmit,
  onInterrupt,
  busy = false,
  leading,
  onActiveChange,
  onToggleVoice,
  voiceState = "idle",
  interimVoiceText,
  onAttachImage,
  hasImageAttachment = false,
  onCaptureScreen,
}: AgentInputOverlayProps) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [focused, setFocused] = useState(false);
  const submission = useRef(0);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (typeof interimVoiceText === "string" && interimVoiceText.length > 0) {
      setText(interimVoiceText);
    }
  }, [interimVoiceText]);

  const active = focused || pending || voiceState !== "idle" || hasImageAttachment || text.trim().length > 0;
  useEffect(() => {
    onActiveChange?.(active);
  }, [active, onActiveChange]);

  async function submit(): Promise<void> {
    const value = text.trim();

    if ((!value && !hasImageAttachment) || disabled) {
      return;
    }

    setPending(true);
    const current = ++submission.current;

    try {
      setText("");
      await onSubmit(value);
    } finally {
      if (current === submission.current) setPending(false);
    }
  }

  const canSend = !disabled && (text.trim().length > 0 || hasImageAttachment);
  const interrupt = () => {
    submission.current += 1;
    setPending(false);
    onInterrupt?.();
  };

  return (
    <div className="avatar-agent-input">
      {leading}
      <input
        value={text}
        disabled={disabled || voiceState === "transcribing"}
        placeholder={
          voiceState === "listening"
            ? "正在听你说，点麦克风结束并发送…"
            : voiceState === "transcribing"
              ? "正在识别语音…"
              : pending
                ? "可以继续输入，打断上一轮…"
                : placeholder
        }
        aria-label={placeholder}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(event) => {
          setText(event.currentTarget.value);
        }}
        onPaste={(event) => {
          if (!onAttachImage) return;
          const items = event.clipboardData?.items;
          if (!items) return;
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item && item.type.startsWith("image/")) {
              const file = item.getAsFile();
              if (file) {
                event.preventDefault();
                onAttachImage(file);
                break;
              }
            }
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && onInterrupt && (pending || busy)) {
            event.preventDefault();
            interrupt();
          }
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            void submit();
          }
        }}
      />

      {onAttachImage ? (
        <>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
             hidden
            onChange={(e) => {
              const f = e.currentTarget.files?.[0];
              e.currentTarget.value = "";
              if (f) onAttachImage(f);
            }}
          />
          <button
            type="button"
            className={"avatar-agent-input__mic" + (hasImageAttachment ? " is-transcribing" : "")}
            disabled={disabled}
            aria-label="发图片给她看"
            title="发图片或截图给她看（也支持直接拖拽或 Ctrl+V 粘贴图片）"
            onClick={() => imageInputRef.current?.click()}
          >
            <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
              <path
                fill="currentColor"
                d="M4 3.5A1.5 1.5 0 0 0 2.5 5v10A1.5 1.5 0 0 0 4 16.5h12a1.5 1.5 0 0 0 1.5-1.5V5A1.5 1.5 0 0 0 16 3.5H4zm2.8 3a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6zm6.5 3.2 2.7 3.8H4l2.4-3 1.8 2.1 5.1-2.9z"
              />
            </svg>
          </button>
        </>
      ) : null}

      {onCaptureScreen ? (
        <button
          type="button"
          className="avatar-agent-input__mic"
          disabled={disabled}
          aria-label="截屏给她看"
          title="截取当前屏幕或窗口画面给她看"
          onClick={onCaptureScreen}
        >
          <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
            <path
              fill="currentColor"
              d="M3 4.5A1.5 1.5 0 0 1 4.5 3h2.2a.8.8 0 0 1 0 1.6H4.6v2.1a.8.8 0 1 1-1.6 0V4.5zm10.3-.7a.8.8 0 0 1 .8-.8h1.4A1.5 1.5 0 0 1 17 4.5v2.2a.8.8 0 1 1-1.6 0V4.6h-1.5a.8.8 0 0 1-.8-.8zM3.8 12.5a.8.8 0 0 1 .8.8v2.1h2.1a.8.8 0 0 1 0 1.6H4.5A1.5 1.5 0 0 1 3 15.5v-2.2a.8.8 0 0 1 .8-.8zm12.4 0a.8.8 0 0 1 .8.8v2.2a1.5 1.5 0 0 1-1.5 1.5h-1.4a.8.8 0 0 1 0-1.6h1.5v-2.1a.8.8 0 0 1 .8-.8zM10 7.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6z"
            />
          </svg>
        </button>
      ) : null}

      {onToggleVoice ? (
        <button
          type="button"
          className={
            "avatar-agent-input__mic" +
            (voiceState === "listening" ? " is-listening" : voiceState === "transcribing" ? " is-transcribing" : "")
          }
          disabled={disabled}
          aria-label={voiceState === "listening" ? "结束说话并发送" : "语音输入"}
          title={
            voiceState === "listening"
              ? "正在听…再点一下结束并发送"
              : voiceState === "transcribing"
                ? "正在识别语音…"
                : "语音输入（开口即打断当前回复）"
          }
          onClick={onToggleVoice}
        >
          <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
            <path
              fill="currentColor"
              d="M10 2.5a2.8 2.8 0 0 0-2.8 2.8v4.4a2.8 2.8 0 0 0 5.6 0V5.3A2.8 2.8 0 0 0 10 2.5zM5.2 9.5a.8.8 0 0 1 .8.8 4 4 0 0 0 8 0 .8.8 0 1 1 1.6 0 5.6 5.6 0 0 1-4.8 5.55v1.85h2a.8.8 0 1 1 0 1.6H7.2a.8.8 0 1 1 0-1.6h2v-1.85A5.6 5.6 0 0 1 4.4 10.3a.8.8 0 0 1 .8-.8z"
            />
          </svg>
        </button>
      ) : null}

      {onInterrupt && (pending || busy) ? (
        <button type="button" className="avatar-agent-input__send" aria-label="停止回复" title="停止回复（Esc）" onClick={interrupt}>
          <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2" fill="currentColor" /></svg>
        </button>
      ) : null}

      <button
        type="button"
        className="avatar-agent-input__send"
        disabled={!canSend}
        aria-label="发送"
        title="发送（回车）"
        onClick={() => void submit()}
      >
        <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
          <path d="M3.4 10.6 16 4.8c.5-.2 1 .3.8.8L11 18.2c-.2.5-1 .5-1.1-.1l-1.3-5.4a.6.6 0 0 0-.4-.4L2.9 11c-.6-.1-.6-.9-.1-1.1z" fill="currentColor" />
        </svg>
      </button>
    </div>
  );
}
