/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createSmokeSession, smokeSkipReason } from './chromeHarness.js';
import { clickOrThrow, SELECTORS, SIDEBAR_POLLING, submitPromptInSidebar, waitForAttachedTabTools } from './sidePanelHelpers.js';
import { makeImage, paddedPng } from '../imageFixtures.js';
import { surveyInput } from '../survey123Fixtures.js';
import type { ChatTurnRequest } from '../../extension/sidepanel/types/index.js';

interface ProviderPart {
  text?: string;
  functionResponse?: { id: string; name: string; response: { content: string }; parts?: Array<{ inlineData: { data: string; mimeType: string } }> };
}
interface ProviderRequest { contents: Array<{ role: string; parts: ProviderPart[] }> }
declare global {
  interface Window { __formReadFixture: { reads: number; failed: boolean; writes: number; submissions: number } }
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('Smoke - a single page read reaches the real companion and Gemini SDK as one tool result with two owned images', {
  skip: smokeSkipReason(), timeout: 90_000,
}, async (t) => {
  const providerRequests: ProviderRequest[] = [];
  const scripted: Array<string | { id: string; name: string; args: Record<string, unknown> }> = [];
  const provider = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body: ProviderRequest = JSON.parse(raw);
    providerRequests.push(body);
    const last = body.contents.at(-1)!.parts;
    const next = scripted.shift();
    const parts = typeof next === 'string' ? [{ text: next }]
      : next ? [{ functionCall: next, thoughtSignature: Buffer.from('fixture').toString('base64') }]
      : last.some(p => p.functionResponse) ? [{ text: 'Fixture received the batch.' }]
      : last.some(p => p.text?.includes('text-only follow-up')) ? [{ text: 'Fixture finished the follow-up.' }]
      : [{ functionCall: { id: 'read-fixture', name: '_0_read_form', args: {} }, thoughtSignature: Buffer.from('fixture').toString('base64') }];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })}\n\n`);
  });
  const providerUrl = await listen(provider);
  const reservation = http.createServer();
  const url = await listen(reservation);
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const site = 'https://form-read-fixture.invalid/forms/current';
  const token = 'local-illustration-test-token';
  let session: Awaited<ReturnType<typeof createSmokeSession>> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let logs = '';
  try {
    session = await createSmokeSession({ survey123Deployments: site, chatBackend: { url, token } });
    const { page, sidebar } = session;
    child = spawn(process.execPath, [path.join(process.cwd(), 'server', 'server.ts')], { env: {
      ...process.env, HOST: '127.0.0.1', PORT: new URL(url).port, MODEL: 'google:gemini-3.6-flash',
      GEMINI_API_KEY: 'local-test-key', GOOGLE_GENERATIVE_AI_BASE_URL: providerUrl, WEBMCP_IMAGE_INPUT: '1',
      WEBMCP_AUTH_TOKEN: token, WEBMCP_LOG_REDACT_BODIES: '0', ALLOWED_EXTENSION_ID: await sidebar.evaluate(() => chrome.runtime.id),
    }, stdio: ['ignore', 'pipe', 'pipe'] });
    const backend = child;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Local companion did not start.')), 12_000);
      backend.stdout!.on('data', chunk => {
        logs += String(chunk);
        if (logs.includes('Backend model server listening')) { clearTimeout(timer); resolve(); }
      });
      backend.stderr!.on('data', chunk => { logs += String(chunk); });
      backend.once('exit', code => { clearTimeout(timer); reject(new Error(`Local companion exited: ${code}`)); });
      backend.once('error', error => { clearTimeout(timer); reject(error); });
    });
    const chat: ChatTurnRequest[] = [];
    sidebar.on('request', r => { if (r.url() === `${url}/api/chat`) chat.push(JSON.parse(r.postData()!)); });
    await page.setRequestInterception(true);
    page.on('request', r => {
      if (r.url() === site) void r.respond({ contentType: 'text/html', body: '<!doctype html><title>Local form</title><textarea id="story" aria-label="Story"></textarea>' });
      else void r.abort('blockedbyclient');
    });
    await page.goto(site);
    const first = paddedPng(await makeImage(), 820 * 1024); // Text limit and ordinary 1 MiB HTTP limit are both too small before splitting.
    const second = await makeImage('png', first.width, first.height, '#2038ed');
    const reviewImage = await makeImage('png', first.width, first.height, '#20ac44');
    const questions = [first, second].map((image, i) => ({
      kind: 'question', path: `/field/${i}`, label: `Fixture question ${i + 1}`, images: [{ alt: null, mediaType: image.mediaType, data: image.data }],
    }));
    await page.evaluate(async ({ questions, reviewImage }) => {
      window.__formReadFixture = { reads: 0, failed: false, writes: 0, submissions: 0 };
      const storyField = document.querySelector<HTMLTextAreaElement>('#story');
      if (!storyField) throw new Error('Missing fixture field.');
      if (!document.modelContext) throw new Error('WebMCP unavailable.');
      await document.modelContext.registerTool({ name: 'read_form', description: 'Read the fixture.', inputSchema: {
        type: 'object', properties: {}, additionalProperties: false,
      }, annotations: { readOnlyHint: true }, execute: args => {
        if (Object.keys(args).length) throw new Error('Expected empty read.');
        window.__formReadFixture.reads++;
        const nodes = window.__formReadFixture.failed ? [questions[0], { ...questions[1], images: [{ alt: null, error: 'DECODE_FAILED' }] }] : questions;
        const reviewNote = { kind: 'note', path: '/review', text: 'Story review is now visible.', images: [reviewImage] };
        return JSON.stringify({ formSessionId: 'private-form-sentinel',
          questions: storyField.value ? [...nodes, reviewNote] : nodes });
      } });
    }, { questions, reviewImage: { alt: null, mediaType: reviewImage.mediaType, data: reviewImage.data } });
    await waitForAttachedTabTools(sidebar, 1);
    const finished = (text: string) => sidebar.waitForFunction((text) =>
      document.querySelector('input[aria-label="Choose attachments"]:enabled') !== null &&
      Array.from(document.querySelectorAll('#chatStream .msg-body, #chatStream .ai-response')).at(-1)?.textContent?.includes(text),
    SIDEBAR_POLLING, text);
    await submitPromptInSidebar(sidebar, 'Read the questions and illustrations.');
    await sidebar.waitForSelector(SELECTORS.permissionAllow);
    assert.match(await sidebar.$eval(SELECTORS.permissionCard, e => e.textContent ?? ''), /all 2 author-provided image/);
    assert.equal(chat.length, 1);
    await clickOrThrow(sidebar, SELECTORS.permissionAllow, 'Send this batch');
    await finished('Fixture received the batch.');
    assert.equal(await page.evaluate(() => window.__formReadFixture.reads), 1);
    assert.equal(chat.length, 2);
    assert.equal(chat[1].attachments, undefined);
    assert.equal(chat[1].attachmentChat, true);
    const wire = chat[1].toolResponses![0].functionResponse;
    const native = providerRequests[1].contents.at(-1)!.parts;
    assert.equal(native.length, 1, 'no synthetic user uploads or separate function results');
    const result = native[0].functionResponse!;
    assert.equal(result.id, wire.id);
    assert.equal(result.name, '_0_read_form');
    assert.deepEqual(result.parts?.map(p => p.inlineData), [first, second].map(i => ({ mimeType: 'image/png', data: i.data })));
    const tree = JSON.parse(result.response.content.split('\n')[0]);
    assert.deepEqual(tree.questions, questions.map((q, i) => ({ ...q, images: [{ alt: null, imagePart: i + 1 }] })));
    for (const [i, image] of [first, second].entries()) {
      assert.ok(result.response.content.includes(`/questions/${i}/images/0`));
      assert.ok(!result.response.content.includes(image.data));
    }
    await submitPromptInSidebar(sidebar, 'A text-only follow-up.');
    await finished('Fixture finished the follow-up.');
    assert.ok(JSON.stringify(providerRequests[2]).includes('Fixture question 1'));
    assert.ok(!JSON.stringify(providerRequests[2]).includes('"inlineData"'));
    assert.equal(await page.evaluate(() => window.__formReadFixture.reads), 1);

    await submitPromptInSidebar(sidebar, 'Read the form again.');
    await sidebar.waitForSelector(SELECTORS.permissionDeny);
    await clickOrThrow(sidebar, SELECTORS.permissionDeny);
    await finished('Sharing was declined');
    assert.equal(providerRequests.length, 4, 'denial sends no tool continuation');
    await page.evaluate(() => { window.__formReadFixture.failed = true; });
    await submitPromptInSidebar(sidebar, 'Read the form once more.');
    await finished('could not read the illustration at /questions/1/images/0');
    assert.equal(await page.evaluate(() => window.__formReadFixture.reads), 3);
    assert.equal(providerRequests.length, 5, 'a failed item sends neither the successful first image nor the page error');
    const audit = await fetch(`${url}/logs?json=true`, { headers: { 'X-WebMCP-Auth': token } });
    assert.equal(audit.status, 200);
    const logText = await audit.text();
    for (const privateData of [first.data, second.data, 'private-form-sentinel', 'Fixture question 1']) {
      assert.ok(!logs.includes(privateData) && !logText.includes(privateData));
    }

    await t.test('one illustrated read, one story write, then a newly declared and executed read of the changed form', async () => {
      await clickOrThrow(sidebar, SELECTORS.newChatButton);
      await page.evaluate(async (inputSchema) => {
        const state = window.__formReadFixture;
        state.failed = false;
        const model = document.modelContext;
        if (!model) throw new Error('WebMCP unavailable.');
        await model.registerTool({ name: 'apply_answers', description: 'Write story text to this local form.', inputSchema,
          execute: args => {
            if (args.formSessionId !== 'private-form-sentinel' || !Array.isArray(args.answers) || args.answers.length !== 1 ||
                args.answers[0].path !== '/field/1' || typeof args.answers[0].value !== 'string') throw new Error('Invalid story input.');
            const storyField = document.querySelector<HTMLTextAreaElement>('#story');
            if (!storyField) throw new Error('Missing fixture field.');
            storyField.value = args.answers[0].value;
            state.writes++;
            return JSON.stringify({ formSessionId: args.formSessionId, status: 'completed', submitted: false,
              results: [{ path: '/field/1', status: 'applied', mutation: 'modified', validation: 'valid' }],
              message: 'Call read_form({}) to inspect the current form. Do not repeat the write.' });
          },
        });
        await model.registerTool({ name: 'submit_form', description: 'Submit the local fixture.',
          inputSchema: { type: 'object', properties: {} }, execute: () => { state.submissions++; return 'Unexpected submission'; } });
      }, surveyInput);
      await waitForAttachedTabTools(sidebar, 3);
      const before = chat.length, beforeProvider = providerRequests.length;
      const readCount = await page.evaluate(() => window.__formReadFixture.reads);
      const story = 'At dusk a small owl returned home.';
      scripted.push({ id: 'before-write', name: '_0_read_form', args: {} },
        { id: 'story-write', name: '_0_apply_answers', args: { formSessionId: 'private-form-sentinel', answers: [{ path: '/field/1', value: story }] } },
        { id: 'after-write', name: '_0_read_form', args: {} }, 'Fixture reviewed the updated form.');
      await submitPromptInSidebar(sidebar, 'Read this form, write the story, then check the updated form. Do not submit it.');
      const waitForTool = (name: string) => sidebar.waitForFunction(name =>
        document.querySelector('.tool-permission-card__tool-name')?.textContent?.trim() === name, SIDEBAR_POLLING, name);
      await waitForTool('read_form');
      await clickOrThrow(sidebar, SELECTORS.permissionAllow, 'Send this batch');
      await waitForTool('apply_answers');
      const hasRead = (request: ChatTurnRequest) => request.tools?.some(tool => tool.name === '_0_read_form');
      assert.equal(hasRead(chat[before + 1]), false, 'merely proposing the write cannot unlock the read');
      await clickOrThrow(sidebar, SELECTORS.permissionAllow, 'Allow once');
      await sidebar.waitForFunction(() => document.querySelector('.tool-permission-card') || document.querySelector('#chatStream .msg.error'), SIDEBAR_POLLING);
      assert.equal(hasRead(chat[before + 2]), true, 'the SDK must receive read_form in the tool list for the post-write round');
      await waitForTool('read_form');
      assert.match(await sidebar.$eval(SELECTORS.permissionCard, node => node.textContent ?? ''), /all 3 author-provided image/);
      assert.equal(chat.length, before + 3, 'fresh pixels stay in the extension until this batch is approved');
      await clickOrThrow(sidebar, SELECTORS.permissionAllow, 'Send this batch');
      await finished('Fixture reviewed the updated form.');
      assert.equal(hasRead(chat[before + 3]), false, 'after rechecking, another read needs another write receipt');
      const reviewed = providerRequests[beforeProvider + 3].contents.at(-1)!.parts[0].functionResponse!;
      assert.equal(reviewed.id, 'after-write');
      assert.equal(reviewed.parts?.length, 3);
      assert.ok([first, second, reviewImage].every((image, i) => reviewed.parts?.[i].inlineData.data === image.data));
      assert.match(reviewed.response.content, /Story review is now visible/);
      assert.doesNotMatch(providerRequests[beforeProvider + 1].contents.at(-1)!.parts[0].functionResponse!.response.content, /Story review is now visible/);
      assert.equal(await sidebar.$('#chatStream .msg.error'), null);
      assert.equal(await page.$eval('textarea#story', field => (field as HTMLTextAreaElement).value), story);
      assert.deepEqual(await page.evaluate(() => window.__formReadFixture),
        { reads: readCount + 2, failed: false, writes: 1, submissions: 0 });
      assert.equal(chat.length, before + 4);
      assert.equal(scripted.length, 0);
    });
  } finally {
    try { await session?.close(); } finally {
      if (child && child.exitCode === null && child.signalCode === null) { const exit = once(child, 'exit'); child.kill(); await exit; }
      await new Promise<void>(resolve => provider.close(() => resolve()));
    }
  }
});
