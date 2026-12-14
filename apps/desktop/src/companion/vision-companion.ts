/**
 * vision-companion —— 多模态「拖拽看图 / 粘贴截图 / 识图共情」（优先级 2）
 *
 * 支持将用户拖入窗口、粘贴或选择的图片（PNG / JPEG / WebP / GIF）校验并转为 Data URL，
 * 连同文字一起交给支持视觉的大模型（如 Qwen-VL / GPT-4o / 本地 LLaVA 等）观察与回应。
 */

export const MAX_VISION_IMAGE_BYTES = 8 * 1024 * 1024;

const ALLOWED_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

export interface VisionAttachment {
  readonly dataUrl: string;
  readonly mimeType: string;
  readonly fileName: string;
  readonly bytes: number;
}

export function inferImageMimeType(file: { type?: string; name?: string }): string | null {
  const rawType = (file.type ?? "").toLowerCase().trim();
  if (ALLOWED_MIMES.has(rawType)) {
    return rawType === "image/jpg" ? "image/jpeg" : rawType;
  }
  const name = (file.name ?? "").toLowerCase().trim();
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
  if (name.endsWith(".webp")) return "image/webp";
  if (name.endsWith(".gif")) return "image/gif";
  return null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return globalThis.btoa(binary);
}

/**
 * 校验并读取图片文件为 base64 Data URL（不依赖浏览器专属 FileReader，Node 测试可直接运行）。
 */
export async function readImageFileAsAttachment(
  file: Blob & { name?: string },
): Promise<VisionAttachment> {
  const mimeType = inferImageMimeType(file);
  if (!mimeType) {
    throw new Error("只支持 PNG、JPG、WebP 或 GIF 格式的图片");
  }
  if (file.size === 0) {
    throw new Error("图片文件是空的");
  }
  if (file.size > MAX_VISION_IMAGE_BYTES) {
    throw new Error("图片太大（超过 8 MB），请选小一点的图片或截图");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const base64 = bytesToBase64(bytes);
  return {
    dataUrl: `data:${mimeType};base64,${base64}`,
    mimeType,
    fileName: file.name?.trim() || "image.png",
    bytes: bytes.byteLength,
  };
}
