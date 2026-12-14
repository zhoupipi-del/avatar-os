/**
 * voidpack —— 免重编译「陪伴礼物包 (.voidpack)」加密导出与导入（优先级 3）
 *
 * 解决痛点：
 *   1. 此前送人需手写 .env.local 并重新编译打包，且 VITE_ 环境变量会明文暴露在前端 bundle 中；
 *   2. 现在在设置面板即可一键将「API Key + 人设 + 克隆音色 ID + 自定义 VRM 模型」打包为单个加密的 .voidpack 文件，
 *      JSON 配置经 PBKDF2-SHA256 + AES-GCM-256 加密，用文本编辑器或 strings 均无法直接提取 sk-... 密钥；
 *   3. 接收方只需在设置里导入（或直接把 .voidpack 拖进小人窗口），即可自动换上形象、写入配置并进入锁定陪伴模式。
 *
 * 二进制格式（Big-Endian）：
 *   [0..8)   Magic: "VOIDPACK" (8 bytes ASCII)
 *   [8]      Version: 1 (uint8)
 *   [9]      Flags: bit0 = hasVrm, bit1 = lockOnImport (uint8)
 *   [10..26) Salt: 16 bytes random
 *   [26..38) IV: 12 bytes random
 *   [38..42) Ciphertext byte length: uint32 BE
 *   [42..42+cLen) AES-GCM Ciphertext of UTF-8 JSON manifest
 *   [42+cLen..)   Optional raw VRM model binary bytes
 */

import type { CompanionSettings } from "./companion-settings";

const MAGIC = "VOIDPACK";
const VERSION = 1;
const FLAG_HAS_VRM = 1 << 0;
const FLAG_LOCK_ON_IMPORT = 1 << 1;
const DEFAULT_PACK_SECRET = "avataros:voidpack:v1:default-gift-seal";

export interface VoidPackManifest {
  readonly version: 1;
  readonly exportedAt: number;
  readonly lockOnImport: boolean;
  readonly settings: Partial<CompanionSettings>;
  readonly vrmFileName?: string | null;
}

export interface ExportVoidPackOptions {
  readonly settings: CompanionSettings;
  /** 导入后是否自动锁定设置界面（隐藏 Key / 人设 / 声音配置，默认 true） */
  readonly lockOnImport?: boolean;
  /** 可选：一并打包进礼物包的自定义 VRM 模型字节与文件名 */
  readonly vrmBytes?: Uint8Array | null;
  readonly vrmFileName?: string | null;
  /** 可选：自定义口令（不填则使用内置密钥派生 + 随机盐加密，防明文扫描） */
  readonly passphrase?: string;
}

export interface ImportedVoidPack {
  readonly manifest: VoidPackManifest;
  readonly vrmBytes: Uint8Array | null;
}

async function deriveAesKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await globalThis.crypto.subtle.importKey(
    "raw",
    enc.encode(passphrase || DEFAULT_PACK_SECRET),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return globalThis.crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations: 10_000,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * 将当前陪伴设置（及可选的自定义 VRM 模型）加密打包为 .voidpack 二进制。
 */
export async function exportVoidPack(options: ExportVoidPackOptions): Promise<Uint8Array> {
  const lockOnImport = options.lockOnImport ?? true;
  const vrmBytes = options.vrmBytes && options.vrmBytes.byteLength > 0 ? options.vrmBytes : null;
  const manifest: VoidPackManifest = {
    version: VERSION,
    exportedAt: Date.now(),
    lockOnImport,
    settings: options.settings,
    vrmFileName: vrmBytes ? options.vrmFileName || "custom.vrm" : null,
  };

  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(options.passphrase ?? DEFAULT_PACK_SECRET, salt);
  const plainBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const cipherBuffer = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    plainBytes as BufferSource,
  );
  const cipherBytes = new Uint8Array(cipherBuffer);

  const vrmLen = vrmBytes ? vrmBytes.byteLength : 0;
  const totalLen = 42 + cipherBytes.byteLength + vrmLen;
  const out = new Uint8Array(totalLen);

  for (let i = 0; i < MAGIC.length; i++) {
    out[i] = MAGIC.charCodeAt(i);
  }
  out[8] = VERSION;
  out[9] = (vrmBytes ? FLAG_HAS_VRM : 0) | (lockOnImport ? FLAG_LOCK_ON_IMPORT : 0);
  out.set(salt, 10);
  out.set(iv, 26);

  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(38, cipherBytes.byteLength, false);
  out.set(cipherBytes, 42);
  if (vrmBytes) {
    out.set(vrmBytes, 42 + cipherBytes.byteLength);
  }
  return out;
}

/**
 * 解密并解析 .voidpack 礼物包二进制。
 */
export async function importVoidPack(
  bytes: Uint8Array,
  passphrase?: string,
): Promise<ImportedVoidPack> {
  if (bytes.byteLength < 42) {
    throw new Error("不是有效的 .voidpack 陪伴包（文件过小）");
  }
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (magic !== MAGIC) {
    throw new Error("不是有效的 .voidpack 陪伴包（文件头不匹配）");
  }
  const version = bytes[8];
  if (version !== VERSION) {
    throw new Error(`陪伴包版本过新（v${version}），请升级客户端后再导入`);
  }
  const flags = bytes[9]!;
  const salt = bytes.subarray(10, 26);
  const iv = bytes.subarray(26, 38);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cipherLen = view.getUint32(38, false);
  if (42 + cipherLen > bytes.byteLength) {
    throw new Error("陪伴包文件已损坏（长度不完整）");
  }

  const cipherBytes = bytes.subarray(42, 42 + cipherLen);
  const key = await deriveAesKey(passphrase ?? DEFAULT_PACK_SECRET, salt);
  let plainBuffer: ArrayBuffer;
  try {
    plainBuffer = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      cipherBytes as BufferSource,
    );
  } catch {
    throw new Error("陪伴包解密失败（口令不正确或文件已损坏）");
  }

  const manifest = JSON.parse(new TextDecoder().decode(plainBuffer)) as VoidPackManifest;
  const hasVrm = (flags & FLAG_HAS_VRM) !== 0 && 42 + cipherLen < bytes.byteLength;
  const vrmBytes = hasVrm ? bytes.slice(42 + cipherLen) : null;

  return {
    manifest: {
      ...manifest,
      lockOnImport: (flags & FLAG_LOCK_ON_IMPORT) !== 0 ? true : Boolean(manifest.lockOnImport),
    },
    vrmBytes,
  };
}
