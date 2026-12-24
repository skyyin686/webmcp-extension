/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebMCPTool } from '../extension/sidepanel/types/index.js';
import assert from 'node:assert/strict';

/** Read only the same public candidate data the fixture model sees. */
export function modelPhotoQuestions(message?: string): Array<{ id: string; label: string }> {
  const questions = JSON.parse(message?.split('\n').at(-1) ?? 'null');
  assert.ok(Array.isArray(questions) && questions.length);
  for (const q of questions) {
    assert.deepEqual(Object.keys(q).sort(), ['id', 'label']);
    assert.equal(typeof q.id, 'string');
    assert.equal(typeof q.label, 'string');
  }
  return questions;
}

export const surveyValue = {
  type: 'object', additionalProperties: false,
  required: ['kind', 'name', 'mediaType', 'width', 'height', 'data'],
  properties: {
    kind: { const: 'image' }, name: { type: 'string', minLength: 1 },
    mediaType: { enum: ['image/png', 'image/jpeg', 'image/webp'] },
    width: { type: 'integer', minimum: 1, maximum: 2048 }, height: { type: 'integer', minimum: 1, maximum: 2048 },
    data: { type: 'string', minLength: 1 },
  },
};
export const surveyInput = {
  type: 'object', additionalProperties: false, required: ['answers', 'formSessionId'],
  properties: { formSessionId: { type: 'string', minLength: 1 }, answers: {
    type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false, required: ['path', 'value'],
      properties: { path: { type: 'string' }, value: { oneOf: [{ type: 'string' }, surveyValue] },
        repeatInstanceId: { type: 'string' }, overwriteToken: { type: 'string' } },
    },
  } },
};
export const lookupSchema = { type: 'object', properties: {}, additionalProperties: false };
export const surveyTools: WebMCPTool[] = [
  { name: 'apply_answers', inputSchema: surveyInput, frameId: 0 },
  { name: 'read_form', inputSchema: lookupSchema, readOnlyHint: true, frameId: 0 },
  { name: 'preview_submission', frameId: 0 }, { name: 'submit_form', frameId: 0 },
];
export const photoField = {
  kind: 'question', type: 'esriQuestionTypeImage', label: 'Fixture photo', path: '/fixture/site_2',
  canFill: true, readOnly: false, enabled: true,
};
