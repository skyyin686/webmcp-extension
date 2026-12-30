/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { AttachmentValidationError, inspectModelImage, MAX_IMAGE_CHAT_BODY_BYTES } from './attachments.ts';

/** Pointer into the returned form tree, never a page URL or a user attachment ID. */
export interface FormToolImage {
  ref: string;
  mediaType: 'image/png';
  data: string;
}

export interface ToolOutcome {
  result?: unknown;
  error?: string;
  formImages?: FormToolImage[];
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const imageRef = /^\/(?:surveyInfo\/(?:header|description)|questions\/\d+(?:\/(?:instances\/\d+\/)?questions\/\d+)*)\/images\/\d+$/;
export const isFormReadName = (name: unknown): boolean => typeof name === 'string' && /^(?:_\d+_)?read_form$/.test(name);

export function hasFormToolImages(responses: unknown): boolean {
  return Array.isArray(responses) && responses.some(r => record(r?.functionResponse?.response) && 'formImages' in r.functionResponse.response);
}

/** Validate the distinct tool-result channel without relaxing user attachment count or mixing rules. */
export function validateFormToolImages(responses: unknown) {
  const images: Array<FormToolImage & { width: number; height: number }> = [];
  if (!Array.isArray(responses) || !hasFormToolImages(responses)) return images;
  let encoded = 0;
  const ids = new Set<string>();
  for (const r of responses) {
    const call = r?.functionResponse;
    if (!record(call?.response) || !('formImages' in call.response)) continue;
    const { result, error, formImages } = call.response;
    if (!isFormReadName(call.name) || typeof call.id !== 'string' || !call.id.trim() || ids.has(call.id) ||
        typeof result !== 'string' || !result || error !== undefined || !Array.isArray(formImages) || !formImages.length) {
      throw new AttachmentValidationError('Form illustrations need a successful read_form result with its own tool call ID. Batch not delivered.');
    }
    ids.add(call.id);
    const refs = new Set<string>();
    for (const [index, item] of formImages.entries()) {
      if (!record(item) || Object.keys(item).length !== 3 || typeof item.ref !== 'string' || item.ref.length > 4096 ||
          !imageRef.test(item.ref) || refs.has(item.ref) || typeof item.data !== 'string' || item.mediaType !== 'image/png') {
        throw new AttachmentValidationError(`Form illustration ${index + 1} has invalid data or ownership. Batch not delivered.`);
      }
      encoded += item.data.length;
      if (encoded > MAX_IMAGE_CHAT_BODY_BYTES) throw new AttachmentValidationError('Form illustrations exceed the 6 MiB request budget. Batch not delivered.');
      refs.add(item.ref);
      try {
        const { width, height } = inspectModelImage(item.data, item.mediaType);
        images.push({ ref: item.ref, data: item.data, mediaType: item.mediaType, width, height });
      } catch (e) {
        if (!(e instanceof AttachmentValidationError)) throw e;
        throw new AttachmentValidationError(`Form illustration ${index + 1} (${item.ref}): ${e.message} Batch not delivered.`);
      }
    }
  }
  for (const r of responses) {
    const f = r?.functionResponse;
    if (ids.has(f?.id) && !hasFormToolImages([r])) {
      throw new AttachmentValidationError('A form illustration call ID was reused. Batch not delivered.');
    }
  }
  return images;
}
