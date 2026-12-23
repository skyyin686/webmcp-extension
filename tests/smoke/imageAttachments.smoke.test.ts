/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import type { Page } from 'puppeteer-core';
import { createSmokeSession, smokeSkipReason } from './chromeHarness.js';
import {
  clickOrThrow, closeSidePanelForTest, frame0ToolName, readPermissionCard, SELECTORS,
  SIDEBAR_POLLING, submitPromptInSidebar,
} from './sidePanelHelpers.js';
import { NAMED_TOOLS } from './smokeServer.js';
import { makeImage, withPngChunk } from '../imageFixtures.js';
import { isImageAttachment, validateAttachments } from '../../shared/attachments.ts';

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

async function addImage(
  sidebar: Page,
  file: { name: string; mediaType: string; data: string },
  paste = false
): Promise<void> {
  await sidebar.evaluate((file, paste) => {
    const bytes = Uint8Array.from(atob(file.data), (character) => character.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], file.name, { type: file.mediaType }));
    if (paste) {
      const composer = document.querySelector<HTMLInputElement>('input.text-input__field');
      if (!composer) throw new Error('Missing composer.');
      composer.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    } else {
      const input = document.querySelector<HTMLInputElement>('input[type="file"]');
      if (!input) throw new Error('Missing file picker.');
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, file, paste);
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

    const other = await browser.newPage();
    await other.goto(`${server.baseUrl}/test-page`);
    await sidebar.waitForFunction(() => document.querySelector('.attachment') === null, SIDEBAR_POLLING);
    await page.bringToFront();
    await sidebar.waitForFunction(() => document.querySelectorAll('.attachment[data-status="ready"]').length === 3, SIDEBAR_POLLING);
    assert.deepEqual(await sidebar.evaluate(() => window.__imagePreviews?.revoked), []);

    server.enqueueReplies(
      { functionCalls: [{ id: 'image-tool', name: frame0ToolName(NAMED_TOOLS.bookFlight.name), args: { flightCode: 'WM101' } }] },
      { text: 'Image task complete.' },
      { text: 'The image is still part of the chat.' },
    );
    await submitPromptInSidebar(sidebar, 'Use the images and notes');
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
    await submitPromptInSidebar(sidebar, 'What about the second image?');
    await sidebar.waitForFunction(() => document.body.textContent?.includes('The image is still part of the chat.'), SIDEBAR_POLLING);
    assert.equal(server.chatRequests[2].attachments, undefined);
    assert.equal(server.chatRequests[2].resume, true);
    assert.equal(server.chatRequests[2].chatId, server.chatRequests[0].chatId);
    assert.deepEqual(await sidebar.evaluate(() => window.__imagePreviews?.revoked), []);

    await clickOrThrow(sidebar, SELECTORS.newChatButton);
    await sidebar.waitForFunction(() => window.__imagePreviews?.revoked.length === 2, SIDEBAR_POLLING);
    const webp = await makeImage('webp');
    await addImage(sidebar, webp);
    await sidebar.waitForSelector('.attachment[data-status="ready"] img');
    server.enqueueReplies({ text: 'WebP image received.' });
    await clickOrThrow(sidebar, SELECTORS.sendButton);
    await sidebar.waitForFunction(() => document.body.textContent?.includes('WebP image received.'), SIDEBAR_POLLING);
    assert.equal(server.chatRequests[3].message, '');
    assert.equal(validateAttachments(server.chatRequests[3].attachments)[0].kind, 'image');
    assert.equal(server.chatRequests[3].resume, undefined);
    await page.close();
    await sidebar.waitForFunction(() => window.__imagePreviews?.revoked.length === 3, SIDEBAR_POLLING);

    await other.bringToFront();
    await sidebar.waitForSelector(SELECTORS.composerInput);
    await addImage(sidebar, png);
    await sidebar.waitForSelector('.attachment[data-status="ready"] img');
    await closeSidePanelForTest(sidebar);
    await sidebar.waitForFunction(() => window.__imagePreviews?.revoked.length === 4, SIDEBAR_POLLING);
    assert.equal(await sidebar.$('.attachment'), null);
    assert.equal(server.chatRequests.length, 4);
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
