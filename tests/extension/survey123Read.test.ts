/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { applySpotlighting, applyTokenLimit, splitFormIllustrations } from '../../extension/sidepanel/services/toolResults.js';
import { readSurveySnapshot, reviewAfterSurveyWrite } from '../../extension/sidepanel/services/survey123ImageAdapter.js';
import { sendChatTurn } from '../../extension/sidepanel/services/chatBridge.js';
import { checkFormCallIds } from '../../server/tools.ts';
import { makeImage, paddedPng } from '../imageFixtures.js';
import { photoField } from '../survey123Fixtures.js';

test('a matching write receipt is evidence to read, not evidence that an overwrite preview modified the field', () => {
  const row = { path: '/story', status: 'confirmation_required', mutation: 'not_modified' };
  const receipt = { formSessionId: 's', status: 'confirmation_required', results: [row] };
  assert.equal(reviewAfterSurveyWrite({ structuredContent: receipt }, 's'), 'preview');
  assert.equal(reviewAfterSurveyWrite({ ...receipt, results: [row, { path: '/title', mutation: 'modified' }] }, 's'), 'write');
  assert.equal(reviewAfterSurveyWrite({ ...receipt, results: [{ ...row, formSessionId: 'another' }] }, 's'), undefined);
  assert.equal(reviewAfterSurveyWrite(receipt, 's', { type: 'number' }), undefined);
});

test('form text retains image order and ownership across regions, notes, groups and same-path repeat instances', async () => {
  const { data, mediaType } = await makeImage();
  const item = { alt: null, mediaType, data };
  const signed = 'https://host.invalid/image?token=private-credential';
  const instances = ['row-a', 'row-b'].map(instanceId => ({ instanceId, questions: [
    { kind: 'question', path: '/group/repeat/item', label: 'Item', images: [item, item] },
  ] }));
  const form = { formSessionId: 'form', surveyInfo: {
    header: { text: 'Title', images: [item] }, description: { text: 'Intro', images: [item] },
  }, questions: [{ kind: 'page', questions: [{ kind: 'group', questions: [
    { kind: 'note', path: '/group/note', text: 'Hint', images: [{ ...item, src: signed }] },
    { kind: 'repeat', path: '/group/repeat', instances },
    { ...photoField, currentValue: { images: [{ data: 'respondent-photo' }] } },
  ] }] }] };
  const raw = JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(form) }] });
  const parsed = splitFormIllustrations(raw, true)!;
  assert.deepEqual(parsed.images.map(i => i.ref), [
    '/surveyInfo/header/images/0', '/surveyInfo/description/images/0', '/questions/0/questions/0/questions/0/images/0',
    ...instances.flatMap((_, row) => [0, 1].map(i => `/questions/0/questions/0/questions/1/instances/${row}/questions/0/images/${i}`)),
  ]);
  const rows = JSON.parse(parsed.text).questions[0].questions[0].questions[1].instances;
  assert.deepEqual(rows.map((r: { instanceId: string; questions: Array<{ path: string; images: Array<{imagePart: number}> }> }) =>
    [r.instanceId, r.questions[0].path, r.questions[0].images.map(i => i.imagePart)]), [
    ['row-a', '/group/repeat/item', [4, 5]], ['row-b', '/group/repeat/item', [6, 7]],
  ]);
  for (const hidden of [data, signed, 'respondent-photo']) assert.ok(!JSON.stringify(parsed.text).includes(hidden));
  const spotlighted = applySpotlighting(applyTokenLimit(parsed.text), { name: 'read_form', untrustedContentHint: true });
  assert.ok(typeof spotlighted === 'string');
  assert.equal(Buffer.from(spotlighted, 'base64').toString('utf8'), parsed.text, 'only the separated form text is encoded');
  assert.throws(() => splitFormIllustrations(raw, false), /not authorized/);
});

test('legacy form reads are text-only; failures and incomplete or invalid batches cannot leak a partial result', async () => {
  const { data } = await makeImage();
  const form = { formSessionId: 's', questions: [photoField] };
  const read = (images: unknown) => splitFormIllustrations(JSON.stringify({ ...form, questions: [{ ...photoField, images }] }), true);
  assert.equal(splitFormIllustrations(JSON.stringify(form), true), undefined);
  // A write can hide every image. A truncated text-only recheck still cannot establish a complete snapshot.
  assert.throws(() => splitFormIllustrations({ ...form, questions: [{ ...photoField, label: 'q'.repeat(100_001) }] },
    true, undefined, 's'), /exceeds 100,000 characters/);
  assert.equal(read([{ alt: null }, { alt: 'Caption' }]), undefined);
  const legacy = splitFormIllustrations({ structuredContent: { ...form, questions: [{
    ...photoField, images: [{ alt: null }, { alt: 'Caption' }],
  }] } }, true)!;
  assert.deepEqual(legacy.images, []);
  assert.deepEqual(JSON.parse(legacy.text).questions[0].images, [{ alt: null }, { alt: 'Caption' }]);
  for (const failed of [{ alt: null, error: 'FETCH_FAILED' }, { alt: null, mediaType: 'image/png', data: `data:image/png;base64,${data}` },
    { alt: null, data, mediaType: 'image/jpeg' }, { alt: null, src: 'https://test.invalid/?token=private' }, { alt: null, data: 'bad' }]) {
    assert.throws(() => read([{ alt: null, mediaType: 'image/png', data }, failed]), /\/questions\/0\/images\/1.*[Bb]atch/);
  }
  for (const body of [{ ...form, imagesComplete: false }, { isError: true, structuredContent: form }, 'x'.repeat(6 * 1024 * 1024 + 1)]) {
    assert.throws(() => splitFormIllustrations(body, true), /[Bb]atch/);
  }
  const tooWide = await makeImage('png', 2049, 1);
  assert.throws(() => read([{ alt: null, mediaType: 'image/png', data: tooWide.data }]), /2048/);
});

test('a legal form larger than the former 2 MiB parser limit supplies only field metadata to the photo writer', async () => {
  const image = paddedPng(await makeImage(), 820 * 1024);
  const item = { mediaType: image.mediaType, data: image.data, alt: null };
  const raw = JSON.stringify({ formSessionId: 'large', questions: [{ ...photoField, images: [item, item] }] });
  assert.ok(Buffer.byteLength(raw) > 2 * 1024 * 1024);
  assert.deepEqual(readSurveySnapshot(raw), { formSessionId: 'large', questions: [{ path: photoField.path, label: photoField.label }] });
  assert.equal(splitFormIllustrations(raw, true)?.images.length, 2);
});

test('only the matching pending read can receive form pixels, never on-device or alongside user attachments', async () => {
  const image = await makeImage();
  const call = { id: 'read-id', name: '_2_read_form', response: { result: 'Form', formImages: [
    { ref: '/questions/0/images/0', mediaType: 'image/png' as const, data: image.data },
  ] } };
  const toolResponses = [{ functionResponse: call }];
  for (const [toolCallId, toolName, input] of [['wrong', call.name, {}], [call.id, '_0_read_form', {}], [call.id, call.name, { path: '/' }]] as const) {
    assert.throws(() => checkFormCallIds([{ role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName, input }] }], toolResponses), /pending/);
  }
  await assert.rejects(sendChatTurn({ toolResponses }, { onDevice: true }), /on-device.*not accept/);
  await assert.rejects(sendChatTurn({ toolResponses, attachments: [image] }), /not to tool results/);
  await assert.rejects(sendChatTurn({ toolResponses: [...toolResponses, ...toolResponses] }), /tool call ID/);
  const many = paddedPng(image, 1024 * 1024);
  await assert.rejects(sendChatTurn({ toolResponses: [{ functionResponse: { ...call, response: { result: 'Form',
    formImages: Array.from({ length: 5 }, (_, i) => ({ ...call.response.formImages[0], ref: `/questions/${i}/images/0`, data: many.data })),
  } } }] }), /6 MiB.*not delivered/);
});
