/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'puppeteer-core';
import { createSmokeSession, smokeSkipReason } from './chromeHarness.js';
import {
  clickOrThrow, closeSettings, closeSidePanelForTest, frame0ToolName, openSettings, readExecutedTools, readPermissionCard,
  scrollToAsUser, SELECTORS, SIDEBAR_POLLING, submitPromptInSidebar, waitForSensitiveAlertsSwitch,
  waitForAttachedTabTools, waitForToolRunOrPrompt,
} from './sidePanelHelpers.js';
import { FRAME_TOOL, NAMED_TOOLS } from './smokeServer.js';

async function selectFile(sidebar: Page, name: string, text: string): Promise<void> {
  await sidebar.evaluate((name, text) => {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error('Attachment picker is missing.');
    const transfer = new DataTransfer();
    transfer.items.add(new File([text], name, { type: 'text/plain' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, name, text);
}

test('Smoke - text files stay tab-scoped and ungranted parameterized calls show their full parameters', { skip: smokeSkipReason(), timeout: 60_000 }, async () => {
  const session = await createSmokeSession({ dismissConsent: true });
  const { sidebar, server, page, browser } = session;
  const contents = 'product,amount\ntea,20\ncoffee,10';
  const imageUrl = `${server.baseUrl}/attachment-image?data=private-file-sentinel`;
  const imageRequests: string[] = [];
  sidebar.on('request', (request) => {
    if (request.url() === imageUrl) imageRequests.push(request.url());
  });
  try {
    await selectFile(sidebar, 'sales.csv', contents);
    await sidebar.waitForSelector('.attachment[data-status="ready"]');
    assert.equal(server.chatRequests.length, 0);
    assert.match(await sidebar.$eval('.attachment-notice', (el) => el.textContent ?? ''), /server's configured model/);
    await clickOrThrow(sidebar, 'button[aria-label="Remove sales.csv"]');
    assert.equal(await sidebar.$('.attachment'), null);
    await selectFile(sidebar, 'sales.csv', contents);
    await sidebar.waitForSelector('.attachment[data-status="ready"]');

    const other = await browser.newPage();
    await other.goto(`${server.baseUrl}/test-page`);
    await sidebar.waitForFunction(() => document.querySelector('.attachment') === null, SIDEBAR_POLLING);
    await page.bringToFront();
    await sidebar.waitForSelector('.attachment[data-status="ready"]');
    server.enqueueReplies(
      { textChunks: ['Tea is highest.\n\n![chart](', imageUrl, ')'] },
      { text: 'Coffee is second.' }
    );
    await clickOrThrow(sidebar, SELECTORS.sendButton);
    await sidebar.waitForFunction(() => document.querySelector('.ai-response')?.textContent?.includes('Tea is highest.'), SIDEBAR_POLLING);
    assert.equal(server.chatRequests[0].message, '');
    assert.deepEqual(server.chatRequests[0].attachments, [{ name: 'sales.csv', mediaType: 'text/csv', text: contents }]);
    assert.ok(server.chatRequests[0].tools?.length);
    assert.equal(await sidebar.$('.chat-bubble .attachment'), null);
    assert.match(await sidebar.$eval('.user-bubble', (el) => el.textContent ?? ''), /sales\.csv/);
    await sidebar.waitForFunction(() => document.querySelector('.ai-response')?.textContent?.includes('Image hidden in file chat'), SIDEBAR_POLLING);
    assert.equal(await sidebar.$('.ai-response img'), null);

    await submitPromptInSidebar(sidebar, 'And second?');
    await sidebar.waitForFunction(() => document.body.textContent?.includes('Coffee is second.'), SIDEBAR_POLLING);
    assert.equal(server.chatRequests[1].chatId, server.chatRequests[0].chatId);
    assert.equal(server.chatRequests[1].attachments, undefined);
    assert.equal(server.chatRequests[1].attachmentChat, true);
    assert.deepEqual(server.chatRequests[1].tools, server.chatRequests[0].tools);
    assert.deepEqual(await readExecutedTools(page), []);
    assert.deepEqual(imageRequests, [], 'file data must not leave the panel through model-generated image URLs');
    assert.ok(await sidebar.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));

    await openSettings(sidebar);
    await clickOrThrow(sidebar, SELECTORS.sensitiveAlertsSwitch);
    await waitForSensitiveAlertsSwitch(sidebar, { ariaChecked: 'false', stored: 'false' });
    await closeSettings(sidebar);
    const firstArgs = { destination: contents + '\n' + 'private value '.repeat(300) + 'last parameter' };
    const secondArgs = { destination: 'A different value from the file' };
    server.enqueueReplies(
      { functionCalls: [
        { id: 'file-call-1', name: frame0ToolName(NAMED_TOOLS.getFlights.name), args: firstArgs },
        { id: 'file-call-2', name: frame0ToolName(NAMED_TOOLS.getFlights.name), args: secondArgs },
      ] },
      { text: 'One call allowed, one denied.' },
    );
    await submitPromptInSidebar(sidebar, 'Use the data to search the page');
    const card = await readPermissionCard(sidebar);
    assert.equal(card.toolName, NAMED_TOOLS.getFlights.name);
    assert.equal(card.alwaysAllowText, null);
    assert.deepEqual(await readExecutedTools(page), [], 'read-only calls must wait, even with alerts off');
    assert.equal(await sidebar.$eval('.tool-permission-card__target span', (el) => el.textContent), server.baseUrl);
    assert.equal(await sidebar.$eval('.tool-permission-card__parameters', (el) => el.textContent), JSON.stringify(firstArgs, null, 2));
    assert.equal(await sidebar.$eval(SELECTORS.permissionAllow, (el) => el.textContent), 'Allow once');
    assert.ok(await sidebar.$eval('.tool-permission-card__parameters', (el) => el.scrollHeight > el.clientHeight));
    for (const selector of [SELECTORS.permissionDeny, SELECTORS.permissionAllow, SELECTORS.permissionUntilClose]) {
      const button = await scrollToAsUser(sidebar, selector);
      assert.ok(button.inViewport && button.clickable, 'long parameters must not make the decisions unreachable');
    }
    await clickOrThrow(sidebar, SELECTORS.permissionAllow);
    await sidebar.waitForFunction(
      (expected) => document.querySelector('.tool-permission-card__parameters')?.textContent === expected,
      SIDEBAR_POLLING, JSON.stringify(secondArgs, null, 2)
    );
    assert.deepEqual(await readExecutedTools(page), [{ name: NAMED_TOOLS.getFlights.name, args: firstArgs }]);
    assert.equal(await sidebar.$(SELECTORS.permissionAlwaysAllow), null);
    await clickOrThrow(sidebar, SELECTORS.permissionDeny);
    await sidebar.waitForFunction(() => document.body.textContent?.includes('One call allowed, one denied.'), SIDEBAR_POLLING);
    assert.equal((await readExecutedTools(page)).length, 1);
    const results = server.chatRequests[3];
    assert.equal(results.attachmentChat, true);
    assert.equal(results.attachments, undefined);
    assert.equal(results.toolResponses?.length, 2);
    assert.match(results.toolResponses?.[1].functionResponse.response.error ?? '', /User denied permission/);

    await clickOrThrow(sidebar, SELECTORS.newChatButton);
    await sidebar.waitForFunction(() => document.querySelector('.user-bubble') === null, SIDEBAR_POLLING);
    assert.equal(await sidebar.$('.attachment-notice'), null);
    await selectFile(sidebar, 'report.pdf', 'not supported');
    await sidebar.waitForFunction(() => document.querySelector('[role="alert"]')?.textContent?.includes('Other formats are not supported'), SIDEBAR_POLLING);
    assert.equal(server.chatRequests.length, 4);
  } finally {
    await session.close();
  }
});

test('Smoke - empty read-only calls run, while site/tool grants survive chats and tabs but expire on panel close', { skip: smokeSkipReason(), timeout: 60_000 }, async () => {
  const session = await createSmokeSession({ dismissConsent: true });
  const { sidebar, server, page, browser } = session;
  const enqueue = (tool: string, args: Record<string, unknown>, reply: string) => server.enqueueReplies(
    { functionCalls: [{ id: reply, name: frame0ToolName(tool), args }] },
    { text: reply }
  );
  const finished = (reply: string) => sidebar.waitForFunction(
    (text) => !document.querySelector('.tool-permission-card') && document.body.textContent?.includes(text),
    SIDEBAR_POLLING, reply
  );
  try {
    await selectFile(sidebar, 'flights.txt', 'WM101');
    await sidebar.waitForSelector('.attachment[data-status="ready"]');
    enqueue(NAMED_TOOLS.getFlights.name, {}, 'Read complete.');
    await clickOrThrow(sidebar, SELECTORS.sendButton);
    assert.equal(await waitForToolRunOrPrompt(page, sidebar, 1), 'executed');
    await finished('Read complete.');
    assert.deepEqual((await readExecutedTools(page))[0], { name: NAMED_TOOLS.getFlights.name, args: {} });

    enqueue(NAMED_TOOLS.bookFlight.name, { flightCode: 'WM101' }, 'Panel permission granted.');
    await submitPromptInSidebar(sidebar, 'Book from the file');
    await readPermissionCard(sidebar);
    assert.match(await sidebar.$eval('#permission-panel-grant-note', (el) => el.textContent ?? ''), /across tabs and new chats/);
    assert.ok((await sidebar.$eval('#permission-panel-grant-note', (el) => el.textContent ?? '')).includes(server.baseUrl));
    await clickOrThrow(sidebar, SELECTORS.permissionUntilClose);
    await finished('Panel permission granted.');

    await clickOrThrow(sidebar, SELECTORS.newChatButton);
    await sidebar.waitForFunction(() => document.querySelector('.user-bubble') === null, SIDEBAR_POLLING);
    enqueue(NAMED_TOOLS.bookFlight.name, { flightCode: 'WM102' }, 'New chat used the grant.');
    await submitPromptInSidebar(sidebar, 'Book another flight');
    assert.equal(await waitForToolRunOrPrompt(page, sidebar, 3), 'executed');
    await finished('New chat used the grant.');

    const sameSite = await browser.newPage();
    await sameSite.goto(`${server.baseUrl}/test-page`);
    await waitForAttachedTabTools(sidebar);
    await sidebar.waitForFunction(() => document.querySelector('.user-bubble') === null, SIDEBAR_POLLING);
    enqueue(NAMED_TOOLS.bookFlight.name, { flightCode: 'WM103' }, 'Other tab used the grant.');
    await submitPromptInSidebar(sidebar, 'Book on this tab');
    assert.equal(await waitForToolRunOrPrompt(sameSite, sidebar, 1), 'executed');
    await finished('Other tab used the grant.');

    const otherSite = await browser.newPage();
    await otherSite.goto(`${server.frameBaseUrl}/test-page`);
    await waitForAttachedTabTools(sidebar);
    await sidebar.waitForFunction(() => document.querySelector('.user-bubble') === null, SIDEBAR_POLLING);
    enqueue(NAMED_TOOLS.bookFlight.name, { flightCode: 'WM104' }, 'Other origin refused.');
    await submitPromptInSidebar(sidebar, 'Try the same tool on a different origin');
    assert.equal(await waitForToolRunOrPrompt(otherSite, sidebar, 1), 'prompted');
    assert.deepEqual(await readExecutedTools(otherSite), []);
    await clickOrThrow(sidebar, SELECTORS.permissionDeny);
    await finished('Other origin refused.');

    await page.bringToFront();
    await sidebar.waitForFunction(() => document.body.textContent?.includes('New chat used the grant.'), SIDEBAR_POLLING);
    enqueue(NAMED_TOOLS.deleteAccount.name, { confirm: true }, 'Irreversible action refused.');
    await submitPromptInSidebar(sidebar, 'Delete the account');
    await readPermissionCard(sidebar);
    assert.equal(await sidebar.$(SELECTORS.permissionUntilClose), null);
    await clickOrThrow(sidebar, SELECTORS.permissionDeny);
    await finished('Irreversible action refused.');

    // Exercise Chrome's real close event even if a panel document is kept alive.
    const closedPanel = await closeSidePanelForTest(sidebar);
    enqueue(NAMED_TOOLS.bookFlight.name, { flightCode: 'WM105' }, 'Closed panel grant expired.');
    await submitPromptInSidebar(sidebar, 'Book after closing the panel');
    assert.equal(await waitForToolRunOrPrompt(page, sidebar, 4), 'prompted', `The panel grant must expire after ${JSON.stringify(closedPanel)}`);
    assert.equal((await readExecutedTools(page)).length, 3);
    await clickOrThrow(sidebar, SELECTORS.permissionDeny);
    await finished('Closed panel grant expired.');
  } finally {
    await session.close();
  }
});

test('Smoke - attachment approval identifies and executes the cross-origin iframe tool', { skip: smokeSkipReason(), timeout: 60_000 }, async () => {
  const session = await createSmokeSession({ dismissConsent: true, testPage: '/frame-host' });
  const { sidebar, server, page } = session;
  try {
    const frameId = await sidebar.evaluate(async (frameUrl) => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab.id === undefined) throw new Error('No target tab.');
      const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
      const frame = frames?.find((frame) => frame.url === frameUrl);
      if (!frame) throw new Error('Target iframe is missing.');
      return frame.frameId;
    }, `${server.frameBaseUrl}/frame-tool`);
    const frame = page.frames().find((frame) => frame.url() === `${server.frameBaseUrl}/frame-tool`);
    assert.ok(frame);
    const args = { text: 'A value from the selected file' };
    await selectFile(sidebar, 'notes.txt', args.text);
    await sidebar.waitForSelector('.attachment[data-status="ready"]');
    server.enqueueReplies(
      { functionCalls: [{ id: 'iframe-file-call', name: `_${frameId}_${FRAME_TOOL.name}`, args }] },
      { text: 'The frame received the approved value.' },
    );
    await clickOrThrow(sidebar, SELECTORS.sendButton);
    const card = await readPermissionCard(sidebar);
    assert.equal(card.toolName, FRAME_TOOL.name);
    assert.equal(card.alwaysAllowText, null);
    assert.equal(await sidebar.$eval('.tool-permission-card__target span', (el) => el.textContent), server.frameBaseUrl);
    assert.deepEqual(await readExecutedTools(frame), []);
    await clickOrThrow(sidebar, SELECTORS.permissionAllow);
    await sidebar.waitForFunction(
      () => document.body.textContent?.includes('The frame received the approved value.'),
      SIDEBAR_POLLING
    );
    assert.deepEqual(await readExecutedTools(frame), [{ name: FRAME_TOOL.name, args }]);
    assert.equal(server.chatRequests[1].attachmentChat, true);
    assert.equal(server.chatRequests[1].toolResponses?.[0].functionResponse.id, 'iframe-file-call');
  } finally {
    await session.close();
  }
});
