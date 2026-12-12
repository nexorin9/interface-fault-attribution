#!/usr/bin/env node
/**
 * 生成托盘图标 PNG（32×32，模板图：只有 alpha，颜色由系统菜单栏决定）。
 *
 * ── 为什么自己写 PNG 编码器 ────────────────────────────────────────────
 *
 * 托盘图标必须是 **PNG**：electron 的 `nativeImage` 不吃 SVG
 * （`createFromDataURL` 只认 PNG/JPEG）。
 * 而本项目不想为了一个 32×32 的图标引入 canvas / sharp 这类重依赖
 * —— Node 自带 `zlib`，PNG 本身只是「IHDR + IDAT + IEND」三段，
 * 编码器 60 行就够，且**完全确定**：同样的输入永远得到同样的字节。
 *
 * ── 图形 ────────────────────────────────────────────────────────────────
 *
 * 一枚「放大镜」：环形镜圈 + 一段斜柄。
 * 取「排查/定位」的语义，与产品名「接口故障归因」一致；
 * 32×32 在 macOS 菜单栏（约 16pt）下仍能认出是个放大镜。
 *
 * 用法：npm run icons:tray
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

/** 图标边长（像素）。 */
const SIZE = 32;
/** 超采样倍数（每像素 4×4 采样做抗锯齿）。 */
const SUPERSAMPLE = 4;

/** CRC32 表（PNG 分块校验）。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC32 校验值。 */
function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buffer) {
    c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 组一个 PNG 分块（长度 + 类型 + 数据 + CRC）。 */
function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

/**
 * 把 RGBA 像素编码成 PNG。
 *
 * @param width 宽
 * @param height 高
 * @param rgba 每像素 4 字节（r,g,b,a）
 */
function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8); // 位深 8
  ihdr.writeUInt8(6, 9); // 颜色类型 6 = RGBA
  ihdr.writeUInt8(0, 10); // 压缩方式
  ihdr.writeUInt8(0, 11); // 过滤方式
  ihdr.writeUInt8(0, 12); // 非隔行

  // 每行前置一个过滤字节（0 = None）。
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 点到线段的距离（画斜柄用）。 */
function distanceToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

/** 放大镜形状在某个采样点的覆盖度（0 或 1）。 */
function covered(x: number, y: number): boolean {
  const ringCenter = 13.5;
  const ringOuter = 9.4;
  const ringInner = 6.3;
  const distance = Math.hypot(x - ringCenter, y - ringCenter);
  if (distance <= ringOuter && distance >= ringInner) return true;
  // 斜柄：从镜圈右下角往外延伸到 27,27
  const handleDistance = distanceToSegment(x, y, 20.2, 20.2, 27.2, 27.2);
  return handleDistance <= 1.75;
}

/** 画一张 32×32 的模板图（黑色 + alpha）。 */
function renderIcon(): Buffer {
  const rgba = Buffer.alloc(SIZE * SIZE * 4);
  const step = 1 / SUPERSAMPLE;
  const samples = SUPERSAMPLE * SUPERSAMPLE;
  for (let py = 0; py < SIZE; py += 1) {
    for (let px = 0; px < SIZE; px += 1) {
      let hits = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const x = px + (sx + 0.5) * step;
          const y = py + (sy + 0.5) * step;
          if (covered(x, y)) hits += 1;
        }
      }
      const alpha = Math.round((hits / samples) * 255);
      const offset = (py * SIZE + px) * 4;
      rgba[offset] = 0;
      rgba[offset + 1] = 0;
      rgba[offset + 2] = 0;
      rgba[offset + 3] = alpha;
    }
  }
  return rgba;
}

/** 主流程：生成并落盘。 */
function main(): void {
  const target = join(root, 'assets', 'tray-icon.png');
  mkdirSync(dirname(target), { recursive: true });
  const png = encodePng(SIZE, SIZE, renderIcon());
  writeFileSync(target, png);
  process.stdout.write(
    `[图标] 托盘图标已生成 ${target}（${SIZE}×${SIZE} · ${png.length} 字节 · 模板图）\n`,
  );
}

main();
