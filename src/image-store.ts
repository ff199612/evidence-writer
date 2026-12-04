import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import type { AppConfig } from './config.js';

/**
 * Draft images are stored under <dataDir>/images and served from /api/image/:id.
 * Keeping them on disk (rather than as base64 in the draft HTML) avoids bloating
 * the SQLite database and keeps DOCX export fast.
 */

const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
};

function imagesDir(config: AppConfig): string {
  const dir = join(config.dataDir, 'images');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

export function saveImage(config: AppConfig, dataUrl: string, name?: string): { id: string; url: string } {
  const match = /^data:(image\/[\w+.-]+);base64,(.*)$/s.exec(dataUrl);
  if (!match) throw new Error('仅支持图片 data URL（data:image/...;base64）');
  const mime = match[1].toLowerCase();
  const ext = MIME_EXT[mime];
  if (!ext) throw new Error(`不支持的图片格式：${mime}`);
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length < 16) throw new Error('图片数据过小');
  if (buffer.length > 24 * 1024 * 1024) throw new Error('图片超过 24MB 上限');
  // Reject data that decodes to something that is not the claimed image type.
  const signatures: Record<string, number[]> = {
    '.png': [0x89, 0x50, 0x4e, 0x47],
    '.jpg': [0xff, 0xd8, 0xff],
    '.gif': [0x47, 0x49, 0x46],
    '.webp': [0x52, 0x49, 0x46, 0x46],
    '.bmp': [0x42, 0x4d],
  };
  const signature = signatures[ext];
  if (signature && !signature.every((byte, index) => buffer[index] === byte)) {
    throw new Error('图片内容与声明的格式不符');
  }
  void name;
  const id = randomUUID();
  writeFileSync(join(imagesDir(config), `${id}${ext}`), buffer);
  return { id, url: `/api/image/${id}${ext}` };
}

export function readImage(config: AppConfig, id: string): { buffer: Buffer; mime: string } | null {
  const dir = resolve(imagesDir(config));
  const target = resolve(join(dir, id));
  // Prevent path traversal out of the images directory.
  if (!target.startsWith(dir + sep)) return null;
  if (!existsSync(target)) return null;
  const ext = extname(target).toLowerCase();
  const mime = Object.entries(MIME_EXT).find(([, value]) => value === ext)?.[0] ?? 'application/octet-stream';
  return { buffer: readFileSync(target), mime };
}
