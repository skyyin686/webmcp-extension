/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { routeImageIntent } from '../../extension/sidepanel/services/imageIntent.js';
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

test('routes explicit read/submit/both instructions and never infers intent from the file name', () => {
  for (const [text, mode] of [
    ['根据这张凭证填写金额', 'read'], ['识别这张图片', 'read'], ['把这张凭证作为附件提交', 'submit'],
    ['将图片作为tool参数提交', 'submit'], ['根据凭证填写金额，并把凭证附上', 'both'],
    ['把图片中的内容填写进当前form，并且进行提交', 'read'],
    ['Submit this image as a tool parameter', 'submit'], ['Read the receipt and attach the original file', 'both'],
    ['根据我的要求把原图提交', 'submit'], ['Read the filename and upload the image', 'submit'],
    ['将图片作为附件提交，不需要模型识别', 'submit'], ['不要上传原图，只识别金额', 'read'],
  ]) {
    assert.deepEqual(routeImageIntent(text, [first], [first.id]), { kind: 'ready', choice: { mode, ids: [first.id] } }, text);
  }
  for (const text of ['', '处理一下这张图', 'Do not read the image. Upload it.', '怎么上传这张图片', '如果需要就提交图片', 'If the website asks, send the photo']) {
    assert.equal(routeImageIntent(text, [first], [first.id]).kind, 'ask', text);
  }
  assert.equal(routeImageIntent('upload the image.png', [{ ...first, name: 'upload the image.png' }], [first.id]).kind, 'ask');
});

test('image references resolve in explicit user order and never guess missing, duplicate, or ambiguous selections', () => {
  const images = [first, second];
  assert.deepEqual(routeImageIntent('Upload back.png and front.png', images, []), {
    kind: 'ready', choice: { mode: 'submit', ids: [second.id, first.id] },
  });
  assert.equal(routeImageIntent('上传这张图片', images, []).kind, 'ask');
  assert.deepEqual(routeImageIntent('上传第二张照片', images, []), { kind: 'ready', choice: { mode: 'submit', ids: [second.id] } });
  assert.deepEqual(routeImageIntent('上传之前的图片', images, [second.id]), { kind: 'ready', choice: { mode: 'submit', ids: [first.id] } });
  assert.equal(routeImageIntent('Upload absent.png', images, [second.id]).kind, 'ask');
  assert.equal(routeImageIntent('Upload front.png', [first, { ...second, name: first.name }], []).kind, 'ask');
  assert.equal(routeImageIntent('请上传三张照片', [first, second], []).kind, 'ask');
  assert.deepEqual(routeImageIntent('Read front.png and upload back.png', images, [first.id, second.id]), {
    kind: 'ready', choice: { mode: 'both', ids: [second.id], readIds: [first.id] },
  });
});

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
