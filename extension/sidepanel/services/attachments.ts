/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AttachmentValidationError,
  inspectImage,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  validateAttachmentFile,
  validateTextAttachments,
  type ImageAttachment,
  type TextAttachment,
} from '../../../shared/attachments.ts';
import type { AttachmentSummary } from '../types/index.js';

export async function readTextAttachment(file: File): Promise<TextAttachment> {
  const mediaType = validateAttachmentFile(file.name, file.size);
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    throw new AttachmentValidationError('Could not read this file. Remove it and select it again.');
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new AttachmentValidationError('This file is not valid UTF-8 text. Save it as UTF-8 and select it again.');
  }
  return validateTextAttachments([{ name: file.name, mediaType, text }])[0];
}

export interface PreparedAttachment extends Pick<AttachmentSummary, 'size' | 'preview' | 'localImage'> {
  attachment?: TextAttachment;
}

export async function blobBase64(blob: Blob): Promise<string> {
  return bytesBase64(new Uint8Array(await blob.arrayBuffer()));
}

export function bytesBase64(encoded: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < encoded.length; offset += 8192) {
    binary += String.fromCharCode(...encoded.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export async function visionAttachment(file: AttachmentSummary): Promise<ImageAttachment> {
  if (!file.localImage?.vision || !file.preview) {
    throw new AttachmentValidationError('No model-sized copy is available. Crop or reattach the image to read it. You can still submit a retained original.');
  }
  return {
    kind: 'image', name: file.name, mediaType: file.localImage.mediaType, width: file.preview.width,
    height: file.preview.height, data: await blobBase64(file.localImage.vision),
  };
}

export async function readAttachment(file: File): Promise<PreparedAttachment> {
  const mediaType = validateAttachmentFile(file.name, file.size);
  if (!mediaType.startsWith('image/')) return { attachment: await readTextAttachment(file), size: file.size };

  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    throw new AttachmentValidationError('Could not read this image. Remove it and select it again.');
  }
  validateAttachmentFile(file.name, bytes.byteLength);
  const metadata = inspectImage(new Uint8Array(bytes));
  if (metadata.mediaType !== mediaType) {
    throw new AttachmentValidationError('The image contents do not match its file extension.');
  }
  const original = new Blob([bytes], { type: metadata.mediaType });
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(original, { imageOrientation: 'from-image' });
  } catch {
    throw new AttachmentValidationError('This image could not be decoded. It may be damaged or unsupported.');
  }
  if (bitmap.width * bitmap.height > MAX_IMAGE_PIXELS) {
    bitmap.close();
    throw new AttachmentValidationError('Images must contain at most 24 million pixels.');
  }
  const originalWidth = bitmap.width;
  const originalHeight = bitmap.height;
  const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  let blob: Blob;
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new AttachmentValidationError('Image processing is unavailable in this browser.');
    context.drawImage(bitmap, 0, 0, width, height);
    blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((result) => {
        if (result) resolve(result);
        else reject(new AttachmentValidationError('Could not prepare this image for sending.'));
      }, mediaType, 0.9);
    });
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
  const vision = blob.size <= MAX_IMAGE_BYTES && blob.type === mediaType ? blob : undefined;
  return {
    localImage: { original, mediaType: metadata.mediaType, width: originalWidth, height: originalHeight, vision },
    size: (vision ?? original).size,
    preview: {
      url: URL.createObjectURL(vision ?? original),
      width: vision ? width : originalWidth, height: vision ? height : originalHeight,
    },
  };
}
