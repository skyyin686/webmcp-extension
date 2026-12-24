/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import type { Page } from 'puppeteer-core';
import { createSmokeSession, smokeSkipReason } from './chromeHarness.js';
import {
  addImage, chooseImageUse, clickOrThrow, closeSidePanelForTest, frame0ToolName, readPermissionCard, SELECTORS,
  SIDEBAR_POLLING, submitPromptInSidebar,
} from './sidePanelHelpers.js';
import { NAMED_TOOLS } from './smokeServer.js';
import { makeImage, withPngChunk } from '../imageFixtures.js';
import { isImageAttachment, validateAttachments } from '../../shared/attachments.ts';
import { TEST_PAGE_TOOL_COUNT } from './smokeServer.js';
import { waitForAttachedTabTools } from './sidePanelHelpers.js';

declare global {
  interface Window {
    __imagePreviews?: { created: string[]; revoked: string[] };
    __releaseImageBlob?: () => void;
    __restoreImageCanvas?: () => void;
  }
}

async function trackPreviews(sidebar: Page): Promise<void> {
  await sidebar.evaluate(() => {
    const state = { created: [] as string[], revoked: [] as string[] };
    window.__imagePreviews = state;
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (object) => {
      const url = create(object);
      state.created.push(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      state.revoked.push(url);
      revoke(url);
    };
  });
}

test('Smoke - image selection, paste, previews, mixed messages, tools and image-only follow-ups', { skip: smokeSkipReason(), timeout: 60_000 }, async () => {
  const session = await createSmokeSession({ dismissConsent: true });
  const { sidebar, server, page, browser } = session;
  try {
    await trackPreviews(sidebar);
    const jpeg = await sharp({ create: { width: 3200, height: 1600, channels: 3, background: '#d52b33' } })
      .jpeg().withMetadata({ orientation: 6, exif: { IFD0: { Copyright: 'private-original-metadata' } } }).toBuffer();
    await addImage(sidebar, { name: 'rotated.jpeg', mediaType: 'image/jpeg', data: jpeg.toString('base64') });
    await sidebar.waitForSelector('.attachment[data-status="ready"] img');
    await clickOrThrow(sidebar, 'button[aria-label="Preview rotated.jpeg"]');
    await sidebar.waitForFunction(() => {
      const image = document.querySelector<HTMLImageElement>('dialog[open] img');
      return image?.complete && image.naturalWidth === 1024 && image.naturalHeight === 2048;
    }, SIDEBAR_POLLING);
    assert.ok(await sidebar.$eval('dialog[open]', (dialog) => {
      const rect = dialog.getBoundingClientRect();
      return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
    }));
    await clickOrThrow(sidebar, 'button[aria-label="Close image preview"]');
    const png = await makeImage();
    await addImage(sidebar, png, true);
    await sidebar.waitForFunction(() => document.querySelectorAll('.attachment[data-status="ready"]').length === 2, SIDEBAR_POLLING);
    await sidebar.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('input[type="file"]');
      if (!input) throw new Error('Missing file picker.');
      const transfer = new DataTransfer();
      transfer.items.add(new File(['The flight code is WM101.'], 'notes.txt', { type: 'text/plain' }));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sidebar.waitForFunction(() => document.querySelectorAll('.attachment[data-status="ready"]').length === 3, SIDEBAR_POLLING);
    assert.equal(server.chatRequests.length, 0, 'selection, paste and local preview must not upload images');
    await chooseImageUse(sidebar, 'read');
    assert.ok(await sidebar.$(`${SELECTORS.sendButton}:disabled`), 'the second image still needs a purpose');

    const other = await browser.newPage();
    await other.goto(`${server.baseUrl}/test-page`);
    await sidebar.waitForFunction(() => document.querySelector('.attachment') === null, SIDEBAR_POLLING);
    await page.bringToFront();
    await sidebar.waitForFunction(() => document.querySelectorAll('.attachment[data-status="ready"]').length === 3, SIDEBAR_POLLING);
    assert.deepEqual(await sidebar.evaluate(() => window.__imagePreviews?.revoked), []);
    assert.deepEqual(await sidebar.$$eval('.attachment select', (selects) => selects.map((s) => (s as HTMLSelectElement).value)), ['read', '']);
    await chooseImageUse(sidebar, 'read', 1);

    server.enqueueReplies(
      { functionCalls: [{ id: 'image-tool', name: frame0ToolName(NAMED_TOOLS.bookFlight.name), args: { flightCode: 'WM101' } }] },
      { text: 'Image task complete.' },
      { text: 'Text follow-up complete.' },
      { text: 'Selected picture received again.' },
    );
    await submitPromptInSidebar(sidebar, 'Read the images and notes');
    await readPermissionCard(sidebar);
    assert.equal(await sidebar.$eval('.tool-permission-card__parameters', (el) => el.textContent), '{\n  "flightCode": "WM101"\n}');
    const sent = validateAttachments(server.chatRequests[0].attachments);
    const sentImages = sent.filter(isImageAttachment);
    assert.equal(sentImages.length, 2);
    assert.equal(sent.length, 3);
    assert.deepEqual([sentImages[0].width, sentImages[0].height], [1024, 2048]);
    const normalized = await sharp(Buffer.from(sentImages[0].data, 'base64')).metadata();
    assert.equal(normalized.exif, undefined, 'EXIF and orientation metadata must not travel to the model');
    assert.equal(normalized.orientation, undefined);
    assert.notEqual(sentImages[0].data, jpeg.toString('base64'));
    await clickOrThrow(sidebar, SELECTORS.permissionAllow);
    await sidebar.waitForFunction(() => document.body.textContent?.includes('Image task complete.'), SIDEBAR_POLLING);
    assert.equal(server.chatRequests[1].attachments, undefined, 'tool results do not retransmit image attachments');
    assert.equal(server.chatRequests[1].attachmentChat, true);
    await submitPromptInSidebar(sidebar, 'Read the second image.');
    await sidebar.waitForFunction(() => document.body.textContent?.includes('Text follow-up complete.'), SIDEBAR_POLLING);
    assert.equal(server.chatRequests[2].attachments, undefined);
    assert.equal(server.chatRequests[2].imageSubmission, undefined);
    assert.equal(server.chatRequests[2].resume, true);
    assert.equal(server.chatRequests[2].chatId, server.chatRequests[0].chatId);
    assert.deepEqual(await sidebar.evaluate(() => window.__imagePreviews?.revoked), []);

    await clickOrThrow(sidebar, `button[aria-label="Use ${png.name} again"]`);
    assert.ok(await sidebar.$(`${SELECTORS.sendButton}:disabled`), 'a reused image needs a new purpose');
    await chooseImageUse(sidebar, 'read');
    assert.equal(server.chatRequests.length, 3, 'use again only changes the draft');
    await clickOrThrow(sidebar, SELECTORS.sendButton);
    await sidebar.waitForFunction(() => document.body.textContent?.includes('Selected picture received again.'), SIDEBAR_POLLING);
    assert.deepEqual(validateAttachments(server.chatRequests[3].attachments), [sentImages[1]]);

    await clickOrThrow(sidebar, SELECTORS.newChatButton);
    await sidebar.waitForFunction(() => window.__imagePreviews?.revoked.length === 2, SIDEBAR_POLLING);
    const webp = await makeImage('webp');
    await addImage(sidebar, webp);
    await sidebar.waitForSelector('.attachment[data-status="ready"] img');
    server.enqueueReplies({ text: 'WebP image received.' });
    assert.ok(await sidebar.$(`${SELECTORS.sendButton}:disabled`));
    await chooseImageUse(sidebar, 'read');
    await clickOrThrow(sidebar, SELECTORS.sendButton);
    await sidebar.waitForFunction(() => document.body.textContent?.includes('WebP image received.'), SIDEBAR_POLLING);
    assert.equal(server.chatRequests[4].message, '');
    assert.equal(validateAttachments(server.chatRequests[4].attachments)[0].kind, 'image');
    assert.equal(server.chatRequests[4].resume, undefined);
    await page.close();
    await sidebar.waitForFunction(() => window.__imagePreviews?.revoked.length === 3, SIDEBAR_POLLING);

    await other.bringToFront();
    await sidebar.waitForSelector(SELECTORS.composerInput);
    await addImage(sidebar, png);
    await sidebar.waitForSelector('.attachment[data-status="ready"] img');
    await closeSidePanelForTest(sidebar);
    await sidebar.waitForFunction(() => window.__imagePreviews?.revoked.length === 4, SIDEBAR_POLLING);
    assert.equal(await sidebar.$('.attachment'), null);
    assert.equal(server.chatRequests.length, 5);
  } finally {
    await session.close();
  }
});

test('Smoke - read fields, submit retained original bytes by ID, or explicitly do both', { skip: smokeSkipReason(), timeout: 60_000 }, async () => {
  const session = await createSmokeSession({ dismissConsent: true });
  const { sidebar, server, page } = session;
  try {
    await page.evaluate(async () => {
      if (!document.modelContext) throw new Error('WebMCP is not available.');
      await document.modelContext.registerTool({
        name: 'submit_evidence', description: 'Submit an original receipt and optional amount.',
        inputSchema: { type: 'object', required: ['evidence'], properties: {
          amount: { type: 'number' },
          evidence: { type: 'object', 'x-webmcp-attachment': 'image', required: ['name', 'mediaType', 'data'],
            properties: { name: { type: 'string' }, mediaType: { type: 'string' }, data: { type: 'string' } } },
        } },
        execute: (args) => {
          window.__executedTools?.push({ name: 'submit_evidence', args });
          return { received: args.evidence };
        },
      });
    });
    await waitForAttachedTabTools(sidebar, TEST_PAGE_TOOL_COUNT + 1);
    const original = await sharp({ create: { width: 100, height: 60, channels: 3, background: 'red' } })
      .jpeg().withMetadata({ exif: { IFD0: { Copyright: 'original-private-marker' } } }).toBuffer();
    const file = { name: 'receipt.jpg', mediaType: 'image/jpeg', data: original.toString('base64') };
    await addImage(sidebar, file);
    await sidebar.waitForSelector('.attachment[data-status="ready"]');
    server.enqueueReplies(
      { functionCalls: [{ name: frame0ToolName(NAMED_TOOLS.bookFlight.name), args: { flightCode: '120' } }] },
      { text: 'Read and filled.' },
    );
    await chooseImageUse(sidebar, 'read');
    await submitPromptInSidebar(sidebar, '根据这张凭证填写金额');
    await readPermissionCard(sidebar);
    assert.equal(await sidebar.$('.original-image-consent'), null);
    const [normalized] = validateAttachments(server.chatRequests[0].attachments);
    assert.ok(isImageAttachment(normalized) && normalized.data !== file.data);
    assert.equal(server.chatRequests[0].imageSubmission, undefined);
    assert.ok(!server.chatRequests[0].tools?.some((tool) => tool.name.endsWith('submit_evidence')));
    await clickOrThrow(sidebar, SELECTORS.permissionAllow);
    await sidebar.waitForFunction(() => document.body.textContent?.includes('Read and filled.'), SIDEBAR_POLLING);
    assert.deepEqual(await page.evaluate(() => window.__executedTools?.map((call) => call.args)), [{ flightCode: '120' }]);

    const enqueueUpload = (reply: string) => server.enqueueReplies((body) => ({
      functionCalls: [{ name: '_0_submit_evidence', args: { amount: 120, evidence: body.imageSubmission?.files[0].id } }],
    }), { text: reply });
    enqueueUpload('First submission denied.');
    await clickOrThrow(sidebar, `button[aria-label="Use ${file.name} again"]`);
    await chooseImageUse(sidebar, 'submit');
    await submitPromptInSidebar(sidebar, '把之前的凭证作为附件提交');
    const card = await readPermissionCard(sidebar);
    assert.equal(card.toolName, 'submit_evidence');
    assert.equal(server.chatRequests[2].attachments, undefined);
    assert.equal(server.chatRequests[2].imageSubmission?.mode, 'submit');
    assert.equal(server.chatRequests[2].imageSubmission?.files[0].name, file.name);
    assert.deepEqual(Object.keys(server.chatRequests[2].imageSubmission!.files[0]).sort(), ['id', 'name']);
    const details = await sidebar.$eval('.original-image-consent', (el) => el.textContent ?? '');
    assert.ok(details.includes('/evidence') && details.includes(file.name) && details.includes('GPS'));
    assert.equal(await sidebar.$eval('.tool-permission-card__target span', (el) => el.textContent), server.baseUrl);
    assert.ok(await sidebar.$('.original-image-consent img[src^="blob:"]'));
    await clickOrThrow(sidebar, SELECTORS.permissionDeny);
    await sidebar.waitForFunction(() => document.body.textContent?.includes('First submission denied.'), SIDEBAR_POLLING);
    assert.equal(await page.evaluate(() => window.__executedTools?.length), 1);

    enqueueUpload('Original submitted.');
    await clickOrThrow(sidebar, `button[aria-label="Use ${file.name} again"]`);
    await chooseImageUse(sidebar, 'submit');
    await submitPromptInSidebar(sidebar, 'Upload receipt.jpg');
    await readPermissionCard(sidebar);
    await clickOrThrow(sidebar, SELECTORS.permissionUntilClose);
    await sidebar.waitForFunction(() => document.body.textContent?.includes('Original submitted.'), SIDEBAR_POLLING);
    const args = await page.evaluate(() => window.__executedTools?.at(-1)?.args);
    assert.deepEqual(args, { evidence: file, amount: 120 }, 'the real tool must receive exactly the original file, including its metadata');
    assert.ok(!JSON.stringify(server.chatRequests).includes(file.data), 'even a tool echo must never put original bytes in the model conversation');

    await addImage(sidebar, { ...file, name: 'another.jpg' });
    await sidebar.waitForSelector('.chat-bubble .attachment[data-status="ready"]');
    enqueueUpload('Both paths complete.');
    await chooseImageUse(sidebar, 'both');
    await submitPromptInSidebar(sidebar, '根据凭证填写金额，并把凭证附上');
    await sidebar.waitForFunction(() => document.body.textContent?.includes('Both paths complete.'), SIDEBAR_POLLING);
    const both = server.chatRequests.at(-2)!;
    assert.equal(both.imageSubmission?.mode, 'both');
    assert.equal(both.imageSubmission?.files[0].name, 'another.jpg');
    const [visionCopy] = validateAttachments(both.attachments);
    assert.ok(isImageAttachment(visionCopy) && visionCopy.data !== file.data);
    assert.deepEqual(await page.evaluate(() => window.__executedTools?.at(-1)?.args.evidence), { ...file, name: 'another.jpg' });
    assert.equal(await page.evaluate(() => window.__executedTools?.length), 3, 'the existing site/tool grant covers the new upload');
    assert.ok(!JSON.stringify(server.chatRequests).includes(file.data));
  } finally {
    await session.close();
  }
});

test('Smoke - same-name photos have separate choices and originals reach an array in composer order', { skip: smokeSkipReason(), timeout: 60_000 }, async () => {
  const session = await createSmokeSession({ dismissConsent: true });
  const { sidebar, server, page } = session;
  try {
    await page.evaluate(async () => {
      if (!document.modelContext) throw new Error('WebMCP is not available.');
      await document.modelContext.registerTool({
        name: 'upload_gallery', description: 'Upload the selected original files.',
        inputSchema: { type: 'object', required: ['photos'], properties: { photos: { type: 'array', items: {
          type: 'object', 'x-webmcp-attachment': 'image', properties: {
            name: { type: 'string' }, mediaType: { type: 'string' }, data: { type: 'string' },
          },
        } } } },
        execute: (args) => {
          window.__executedTools?.push({ name: 'upload_gallery', args });
          return 'ok';
        },
      });
    });
    await waitForAttachedTabTools(sidebar, TEST_PAGE_TOOL_COUNT + 1);
    const small = await makeImage();
    const noisy = await sharp(randomBytes(768 * 768 * 3), { raw: { width: 768, height: 768, channels: 3 } }).png().toBuffer();
    assert.ok(noisy.byteLength > 1024 * 1024);
    const large = { ...small, data: noisy.toString('base64') };
    await addImage(sidebar, large);
    await addImage(sidebar, small);
    await sidebar.waitForFunction(() => document.querySelectorAll('.attachment[data-status="ready"]').length === 2, SIDEBAR_POLLING);
    assert.match(await sidebar.$eval('.attachment-list', (list) => list.textContent ?? ''), /original submission only/);
    assert.ok(await sidebar.$('.attachment:first-child option[value="read"]:disabled'));
    assert.ok(await sidebar.$('.attachment:first-child option[value="both"]:disabled'));
    await chooseImageUse(sidebar, 'submit', 1);
    assert.ok(await sidebar.$(`${SELECTORS.sendButton}:disabled`));
    await chooseImageUse(sidebar, 'submit', 0);
    assert.equal(server.chatRequests.length, 0);
    server.enqueueReplies((body) => ({ functionCalls: [{
      name: '_0_upload_gallery', args: { photos: body.imageSubmission?.files.map((file) => file.id) },
    }] }), { text: 'Gallery complete.' });
    await submitPromptInSidebar(sidebar, '处理一下这张图');
    await readPermissionCard(sidebar);
    assert.equal(server.chatRequests[0].attachments, undefined);
    assert.equal(await sidebar.$$eval('.original-image-consent img', (images) => images.length), 2);
    await clickOrThrow(sidebar, SELECTORS.permissionAllow);
    await sidebar.waitForFunction(() => document.body.textContent?.includes('Gallery complete.'), SIDEBAR_POLLING);
    const received = await page.evaluate(() => window.__executedTools?.at(-1)?.args.photos);
    assert.ok(Array.isArray(received) && received.length === 2);
    assert.ok(received[0].data === large.data && received[1].data === small.data, 'bytes and user-selected order must match');
    assert.ok(server.chatRequests.every((request) => !JSON.stringify(request).includes(small.data) && !JSON.stringify(request).includes(large.data)));
  } finally {
    await session.close();
  }
});

test('Smoke - invalid images never upload, and removing an image during preparation releases its late preview', { skip: smokeSkipReason(), timeout: 60_000 }, async () => {
  const session = await createSmokeSession({ dismissConsent: true });
  const { sidebar, server } = session;
  try {
    await trackPreviews(sidebar);
    const png = await makeImage();
    const huge = Buffer.from(png.data, 'base64');
    huge.writeUInt32BE(6000, 16);
    huge.writeUInt32BE(4001, 20);
    const cases = [
      { file: { ...png, name: 'fake.png', data: Buffer.from('<svg></svg>').toString('base64') }, error: 'not a valid PNG' },
      { file: { ...withPngChunk(png, 'acTL', new Uint8Array(8)), name: 'animated.png' }, error: 'Animated images' },
      { file: { ...png, name: 'huge.png', data: huge.toString('base64') }, error: '24 million pixels' },
    ];
    for (const { file, error } of cases) {
      await addImage(sidebar, file);
      await sidebar.waitForFunction((text) => document.querySelector('.attachment__error')?.textContent?.includes(text), SIDEBAR_POLLING, error);
      assert.equal(server.chatRequests.length, 0);
      await clickOrThrow(sidebar, `button[aria-label="Remove ${file.name}"]`);
    }
    await sidebar.evaluate(() => {
      const original = HTMLCanvasElement.prototype.toBlob;
      window.__restoreImageCanvas = () => { HTMLCanvasElement.prototype.toBlob = original; };
      HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
        original.call(this, (blob) => {
          window.__releaseImageBlob = () => callback(blob);
        }, type, quality);
      };
    });
    await addImage(sidebar, png);
    await sidebar.waitForFunction(() => Boolean(window.__releaseImageBlob), SIDEBAR_POLLING);
    await clickOrThrow(sidebar, `button[aria-label="Remove ${png.name}"]`);
    await sidebar.evaluate(() => {
      window.__restoreImageCanvas?.();
      window.__releaseImageBlob?.();
      delete window.__releaseImageBlob;
      delete window.__restoreImageCanvas;
    });
    await sidebar.waitForFunction(
      () => window.__imagePreviews?.created.length === 1 && window.__imagePreviews.revoked.length === 1,
      SIDEBAR_POLLING
    );
    assert.equal(await sidebar.$('.attachment'), null);
    assert.equal(server.chatRequests.length, 0);
  } finally {
    await session.close();
  }
});
