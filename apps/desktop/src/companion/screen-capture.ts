/**
 * screen-capture —— 快捷「一键截屏给 TA 看」共情（方向 4）
 *
 * 通过 WebView2 / 浏览器原生 getDisplayMedia 捕获当前屏幕或窗口的一帧画面，
 * 自动按最大宽度（默认 1280px）等比缩放并编码为轻量 JPEG VisionAttachment，
 * 捕获完成后立即关闭屏幕流（绝不后台持续录屏），直接放进输入框待发送。
 */

import { readImageFileAsAttachment, type VisionAttachment } from "./vision-companion";

export const MAX_SCREENSHOT_DIMENSION = 1280;

export function scaleDimensions(
  width: number,
  height: number,
  maxDim = MAX_SCREENSHOT_DIMENSION,
): { width: number; height: number } {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const longest = Math.max(w, h);
  if (longest <= maxDim) return { width: w, height: h };
  const ratio = maxDim / longest;
  return {
    width: Math.max(1, Math.round(w * ratio)),
    height: Math.max(1, Math.round(h * ratio)),
  };
}

export interface CaptureScreenOptions {
  /** 测试可注入自定义抓帧实现，返回图像 Blob */
  readonly captureBlobImpl?: () => Promise<Blob>;
}

async function defaultBrowserCaptureBlob(): Promise<Blob> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getDisplayMedia) {
    throw new Error("当前环境不支持一键截屏，请直接使用 Ctrl+V 粘贴截图或拖入图片");
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: false,
  });
  try {
    const video = document.createElement("video");
    video.srcObject = stream;
    video.muted = true;
    await video.play();

    const rawW = video.videoWidth || 1280;
    const rawH = video.videoHeight || 720;
    const { width, height } = scaleDimensions(rawW, rawH, MAX_SCREENSHOT_DIMENSION);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建截屏画布");
    ctx.drawImage(video, 0, 0, width, height);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), "image/jpeg", 0.85),
    );
    if (!blob) throw new Error("截屏编码失败");
    return blob;
  } finally {
    stream.getTracks().forEach((t) => t.stop());
  }
}

/**
 * 截取一帧屏幕画面并转为多模态图片附件（VisionAttachment）。
 */
export async function captureScreenAsAttachment(
  options: CaptureScreenOptions = {},
): Promise<VisionAttachment> {
  const capture = options.captureBlobImpl ?? defaultBrowserCaptureBlob;
  const blob = await capture();
  const named = Object.assign(blob, { name: "screen-capture.jpg" });
  return readImageFileAsAttachment(named);
}
