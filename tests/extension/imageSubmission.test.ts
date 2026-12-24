/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bindOriginalImages, consentOriginals, imageToolContract, materializeOriginalImages,
} from '../../extension/sidepanel/services/imageToolArguments.js';
import { buildToolDecls } from '../../extension/sidepanel/services/toolEncoder.js';
import type { AttachmentSummary } from '../../extension/sidepanel/types/index.js';
import { makeImage, paddedPng } from '../imageFixtures.js';

const first = { id: `att_${crypto.randomUUID()}`, name: 'front.png', size: 10 };
const second = { id: `att_${crypto.randomUUID()}`, name: 'back.png', size: 20 };
const marked = {
  type: 'object', 'x-webmcp-attachment': 'image', additionalProperties: false,
  properties: { name: { type: 'string' }, mediaType: { type: 'string' }, data: { type: 'string' } },
  required: ['name', 'mediaType', 'data'],
};
const schema = {
  type: 'object', required: ['form'],
  properties: { form: { type: 'object', required: ['evidence'], properties: {
    evidence: { type: 'array', items: marked, maxItems: 3 }, amount: { type: 'number' },
  } } },
};

test('only opt-in fields get references; the page schema remains intact and optional unrelated fields still work', () => {
  const tool = { name: 'submit', inputSchema: schema };
  const plain = { name: 'ordinary', inputSchema: { type: 'object', properties: { image: { type: 'object' } } } };
  const optional = { name: 'optional', inputSchema: { type: 'object', properties: { evidence: marked, amount: { type: 'number' } } } };
  assert.deepEqual(buildToolDecls([plain], [first], true), []);
  assert.equal(buildToolDecls([tool]).length, 0);
  assert.deepEqual(buildToolDecls([optional])[0].parameters, { type: 'object', properties: { amount: { type: 'number' } } });
  const projected = buildToolDecls([tool], [first], true);
  assert.match(JSON.stringify(projected), new RegExp(first.id));
  assert.doesNotMatch(JSON.stringify(projected), /x-webmcp-attachment|"data"/);
  assert.equal(schema.properties.form.properties.evidence.items, marked);
  assert.deepEqual(imageToolContract(plain.inputSchema, [first]).fields, []);
});

test('hydrates only selected references with exact original bytes, including originals larger than the model copy limit', async () => {
  const big = paddedPng(await makeImage(), 1024 * 1024 + 100);
  const small = await makeImage();
  const images: AttachmentSummary[] = [first, second].map((summary, i) => ({
    ...summary, localImage: {
      mediaType: 'image/png', width: 8, height: 4, original: new Blob([Buffer.from(i ? small.data : big.data, 'base64')]),
    },
  }));
  const args = { form: { amount: 120, evidence: [first.id, second.id] } };
  const { fields } = imageToolContract(schema, images);
  const bindings = bindOriginalImages(fields, args, images, new Set());
  assert.deepEqual(consentOriginals(bindings).map(({ field, size }) => [field, size]), [
    ['/form/evidence/0', 1024 * 1024 + 100], ['/form/evidence/1', Buffer.from(small.data, 'base64').length],
  ]);
  const payload = await materializeOriginalImages(args, bindings, schema, new AbortController().signal);
  assert.deepEqual(payload, { form: { amount: 120, evidence: [
    { name: first.name, mediaType: 'image/png', data: big.data }, { name: second.name, mediaType: 'image/png', data: small.data },
  ] } });
  assert.deepEqual(args.form.evidence, [first.id, second.id], 'the model arguments must remain references');
  for (const value of [[second.id, first.id], [second.id], ['unknown'], [first.id, first.id], [{ data: big.data }], [], 'not-an-array']) {
    assert.throws(() => bindOriginalImages(fields, { form: { evidence: value } }, images, new Set()));
  }
  assert.throws(() => bindOriginalImages(fields, args, images, new Set([first.id])));
  assert.throws(() => bindOriginalImages(fields, args, [], new Set()));
  assert.throws(() => bindOriginalImages(fields, args, [first, second], new Set()), /available original/);
  await assert.rejects(materializeOriginalImages({ form: { ...args.form, amount: 'not a number' } }, bindings, schema, new AbortController().signal), /schema/);
});
