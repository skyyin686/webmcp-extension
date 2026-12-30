/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import sharp from 'sharp';
import {
  AttachmentValidationError,
  decodeImageData,
  isImageAttachment,
  MAX_IMAGE_DIMENSION,
  type Attachment, type ImageAttachment,
} from '../shared/attachments.ts';

/** Fully decodes bounded images; a plausible header alone is not proof of a valid image. */
export async function validateImageAttachments(attachments: readonly Attachment[]): Promise<void> {
  for (const attachment of attachments) {
    if (!isImageAttachment(attachment)) continue;
    await validateImagePixels(attachment);
  }
}

export async function validateImagePixels(attachment: Pick<ImageAttachment, 'data' | 'width' | 'height'>): Promise<void> {
  const bytes = decodeImageData(attachment.data);
  try {
    const image = sharp(bytes, { limitInputPixels: MAX_IMAGE_DIMENSION ** 2, failOn: 'warning' });
    const metadata = await image.metadata();
    if (metadata.width !== attachment.width || metadata.height !== attachment.height || (metadata.pages ?? 1) !== 1) {
      throw new AttachmentValidationError('The image dimensions or frame count are invalid.');
    }
    if (metadata.exif || metadata.xmp || metadata.iptc) {
      throw new AttachmentValidationError('The image still contains metadata. Remove it and attach it again through the extension.');
    }
    await image.stats();
  } catch (error) {
    if (error instanceof AttachmentValidationError) throw error;
    throw new AttachmentValidationError('An image could not be decoded. Remove it and attach a valid static image.');
  }
}
