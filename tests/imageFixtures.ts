/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import sharp from 'sharp';
import { crc32 } from 'node:zlib';
import type { ImageAttachment } from '../shared/attachments.ts';

export async function makeImage(format: 'png' | 'jpeg' | 'webp' = 'png', width = 8, height = 4, background = '#d52b33'): Promise<ImageAttachment> {
  const bytes = await sharp({ create: { width, height, channels: 3, background } }).toFormat(format).toBuffer();
  return {
    kind: 'image', name: `diagram.${format}`, width, height, data: bytes.toString('base64'),
    mediaType: format === 'png' ? 'image/png' : format === 'jpeg' ? 'image/jpeg' : 'image/webp',
  };
}

export function withPngChunk(image: ImageAttachment, type: string, data: Uint8Array): ImageAttachment {
  const original = Buffer.from(image.data, 'base64');
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  chunk.set(data, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return { ...image, data: Buffer.concat([original.subarray(0, -12), chunk, original.subarray(-12)]).toString('base64') };
}

export function paddedPng(image: ImageAttachment, byteLength: number): ImageAttachment {
  const padding = byteLength - Buffer.from(image.data, 'base64').length - 12;
  if (padding < 0) throw new Error('The requested PNG fixture size is too small.');
  return withPngChunk(image, 'npAd', new Uint8Array(padding));
}
