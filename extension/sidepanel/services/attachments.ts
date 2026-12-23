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
  validateAttachments,
  validateTextAttachments,
  type Attachment,
  type TextAttachment,
} from '../../../shared/attachments.ts';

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

export interface PreparedAttachment {
  attachment: Attachment;
  size: number;
  preview?: { url: string; width: number; height: number };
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
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([bytes], { type: mediaType }), { imageOrientation: 'from-image' });
  } catch {
    throw new AttachmentValidationError('This image could not be decoded. It may be damaged or unsupported.');
  }
  if (bitmap.width * bitmap.height > MAX_IMAGE_PIXELS) {
    bitmap.close();
    throw new AttachmentValidationError('Images must contain at most 24 million pixels.');
  }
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
  if (blob.size > MAX_IMAGE_BYTES) {
    throw new AttachmentValidationError('The prepared image exceeds 1 MiB. Crop it or choose a smaller image; it was not compressed further or sent.');
  }
  const encoded = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < encoded.length; offset += 8192) {
    binary += String.fromCharCode(...encoded.subarray(offset, offset + 8192));
  }
  const attachment = validateAttachments([{
    kind: 'image', name: file.name, mediaType, width, height, data: btoa(binary),
  }])[0];
  return {
    attachment,
    size: blob.size,
    preview: { url: URL.createObjectURL(blob), width, height },
  };
}
