/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readAttachment, readTextAttachment } from '../../extension/sidepanel/services/attachments.js';
import { makeImage, paddedPng, withPngChunk } from '../imageFixtures.js';
import {
  MAX_ATTACHMENT_BYTES,
  decodeImageData,
  inspectImage,
  validateAttachments,
  validateAttachmentSelection,
  validateImageSubmission,
  validateTextAttachments,
} from '../../shared/attachments.ts';

test('reads UTF-8 text locally, strips the BOM, and determines the media type from the extension', async () => {
  const text = 'product,amount\n\u8336,20\ncoffee,10';
  const attachment = await readTextAttachment(new File(['\ufeff', text], 'sales.CSV', { type: 'application/octet-stream' }));
  assert.deepEqual(attachment, { name: 'sales.CSV', mediaType: 'text/csv', text });
});

test('static PNG, JPEG and WebP files validate as images alongside text, not as Base64 text prompts', async () => {
  for (const format of ['png', 'jpeg', 'webp'] as const) {
    const image = await makeImage(format);
    const text = { name: 'notes.txt', mediaType: 'text/plain', text: 'Compare this with the image.' };
    assert.deepEqual(validateAttachments([text, image]), [text, image]);
    assert.deepEqual(inspectImage(decodeImageData(image.data)), { width: 8, height: 4, mediaType: image.mediaType });
  }
});

test('images enforce exact encoded byte and source/pixel limits before decoding pixels', async () => {
  const image = await makeImage();
  const atLimit = paddedPng(image, 1024 * 1024);
  assert.equal(decodeImageData(atLimit.data).byteLength, 1024 * 1024);
  assert.deepEqual(validateAttachments([atLimit]), [atLimit]);
  assert.throws(() => validateAttachments([paddedPng(image, 1024 * 1024 + 1)]), /at most 1 MiB/);
  validateAttachmentSelection([{ name: 'photo.jpg', size: 10 * 1024 * 1024 }]);
  assert.throws(() => validateAttachmentSelection([{ name: 'photo.jpg', size: 10 * 1024 * 1024 + 1 }]), /10 MiB/);
  const header = Buffer.from(image.data, 'base64');
  header.writeUInt32BE(6000, 16);
  header.writeUInt32BE(4000, 20);
  assert.equal(inspectImage(header).width, 6000);
  header.writeUInt32BE(4001, 20);
  await assert.rejects(readAttachment(new File([header], 'huge.png')), /24 million pixels/);
});

test('spoofed, malformed and animated images are rejected rather than reduced to their first frame', async () => {
  const image = await makeImage();
  assert.throws(() => inspectImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), /not a valid PNG/);
  for (const bad of [
    { ...image, name: 'diagram.jpg' },
    { ...image, mediaType: 'image/jpeg' },
    { ...image, width: 9 },
    { ...image, data: 'data:image/png;base64,' + image.data },
    { ...image, data: '!!!!' },
  ]) {
    assert.throws(() => validateAttachments([bad]));
  }
  const apng = withPngChunk(image, 'acTL', new Uint8Array([0, 0, 0, 2, 0, 0, 0, 0]));
  assert.throws(() => validateAttachments([apng]), /Animated images/);
  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0);
  webp.writeUInt32LE(22, 4);
  webp.write('WEBPVP8X', 8);
  webp.writeUInt32LE(10, 16);
  webp[20] = 2;
  assert.throws(() => inspectImage(webp), /Animated images/);
});

test('ten photos fit in a message, but an eleventh photo or a fourth text file does not', async () => {
  const image = await makeImage();
  const photos = Array.from({ length: 10 }, (_, i) => ({ ...image, name: `photo-${i}.png` }));
  const text = { name: 'notes.txt', mediaType: 'text/plain', text: 'notes' };
  const references = photos.map(({ name }) => ({ id: `att_${crypto.randomUUID()}`, name }));
  for (const batch of [photos, [...photos.slice(0, 7), text, text, text]]) {
    validateAttachmentSelection(batch.map(({ name }) => ({ name, size: 5 })));
    assert.deepEqual(validateAttachments(batch), batch);
  }
  for (const [batch, error] of [
    [[...photos, image], /at most 10/],
    [[...photos.slice(0, 6), text, text, text, text], /at most 3 text files/],
  ] as const) {
    assert.throws(() => validateAttachmentSelection(batch.map(({ name }) => ({ name, size: 5 }))), error);
    assert.throws(() => validateAttachments(batch), error);
  }
  assert.deepEqual(validateImageSubmission({ mode: 'submit', files: references })?.files, references);
  assert.throws(() => validateImageSubmission({ mode: 'submit', files: [...references, { id: `att_${crypto.randomUUID()}`, name: 'extra.png' }] }), /1 to 10/);
});

test('rejects unsupported, empty, binary and invalid UTF-8 files instead of replacing their content', async () => {
  const cases: Array<[File, RegExp]> = [
    [new File(['text'], 'document.pdf'), /Other formats are not supported/],
    [new File([], 'empty.txt'), /Empty files/],
    [new File([' \n\t'], 'blank.md'), /readable UTF-8 text/],
    [new File(['hello\u0000world'], 'binary.txt'), /binary data/],
    [new File([new Uint8Array([0xc3, 0x28])], 'invalid.txt'), /not valid UTF-8/],
  ];
  for (const [file, error] of cases) await assert.rejects(readTextAttachment(file), error);

  class UnreadableFile extends File {
    override async arrayBuffer(): Promise<ArrayBuffer> {
      throw new Error('The file is no longer available.');
    }
  }
  await assert.rejects(readTextAttachment(new UnreadableFile(['text'], 'gone.txt')), /Could not read this file/);
});

test('enforces exact byte, aggregate and count limits both locally and on the wire', async () => {
  const text = '\u4e2d'.repeat(Math.floor(MAX_ATTACHMENT_BYTES / 3)) + 'a';
  const atLimit = { name: 'data.txt', mediaType: 'text/plain', text };
  assert.equal(new TextEncoder().encode(text).byteLength, MAX_ATTACHMENT_BYTES);
  assert.deepEqual(validateTextAttachments([atLimit, atLimit]), [atLimit, atLimit]);
  assert.deepEqual(await readTextAttachment(new File([text], 'data.txt')), atLimit);
  assert.throws(() => validateTextAttachments([{ ...atLimit, text: text + 'a' }]), /64 KiB/);
  await assert.rejects(readTextAttachment(new File([text + 'a'], 'data.txt')), /64 KiB/);
  assert.throws(() => validateTextAttachments([atLimit, atLimit, { ...atLimit, text: 'a' }]), /128 KiB/);
  assert.throws(() => validateAttachmentSelection([
    { name: 'a.txt', size: MAX_ATTACHMENT_BYTES },
    { name: 'b.txt', size: MAX_ATTACHMENT_BYTES },
    { name: 'c.txt', size: 1 },
  ]), /128 KiB/);
  assert.throws(() => validateTextAttachments(Array(4).fill({ ...atLimit, text: 'a' })), /at most 3/);
  assert.throws(() => validateAttachmentSelection(Array(4).fill({ name: 'a.txt', size: 1 })), /at most 3/);
});

test('does not trust attachment shapes, MIME types, file names or malformed Unicode from the network', () => {
  const valid = { name: 'notes.txt', mediaType: 'text/plain', text: 'notes' };
  for (const value of [
    null,
    {},
    ['text'],
    [{ ...valid, text: 12 }],
    [{ ...valid, mediaType: 'text/html' }],
    [{ ...valid, name: '../notes.txt' }],
    [{ ...valid, name: 'notes\n.txt' }],
    [{ ...valid, text: '\ud800' }],
  ]) {
    assert.throws(() => validateTextAttachments(value));
  }
  assert.equal(validateTextAttachments([{ ...valid, text: '\ud83d\ude00' }])[0].text, '\ud83d\ude00');
});
