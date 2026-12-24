/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createSmokeSession, smokeSkipReason } from './chromeHarness.js';
import { addImage, chooseImageUse, clickOrThrow, readPermissionCard, SELECTORS, SIDEBAR_POLLING, submitPromptInSidebar, waitForAttachedTabTools } from './sidePanelHelpers.js';
import { lookupSchema, photoField, surveyInput } from '../survey123Fixtures.js';

interface SurveyFixture {
  session: string;
  duplicate: boolean;
  unknown: boolean;
  reads: object[];
  writes: object[];
  photos: Record<string, string>;
  submissions: number;
}

declare global {
  interface Window { __surveyFixture: SurveyFixture }
}

test('Smoke - fill one pinned Survey123 Image field, never overwrite or submit, and show only verified results', {
  skip: smokeSkipReason(), timeout: 90_000,
}, async () => {
  // Every request on this page is intercepted locally. No real survey or model endpoint is contacted.
  const origin = 'https://survey-fixture.invalid:8443';
  const url = `${origin}/forms/test`;
  const session = await createSmokeSession({ survey123Deployments: `${origin}/forms` });
  const { page, sidebar, server } = session;
  const prompt = '把这张图片填写到“路灯整体照片”这一题中';
  const label = '路灯整体照片';
  const alternatePath = '/fixture/other_photo';
  const modelClaim = 'Model claim: the entire survey was submitted.';
  const finished = (text: string) => sidebar.waitForFunction((text) =>
    document.body.innerText.includes(text) && !document.querySelector('button[aria-label="stop"]'), SIDEBAR_POLLING, text);
  const enqueue = (extra = false) => server.enqueueReplies((body) => ({
    text: modelClaim,
    functionCalls: [
      { name: '_0_apply_answers', args: { attachmentId: body.imageSubmission?.files[0].id } },
      ...(extra ? [{ name: '_0_submit_form', args: {} }] : []),
    ],
  }), { text: modelClaim });
  try {
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.url() === url) void req.respond({ contentType: 'text/html', body: '<!doctype html><title>Local survey fixture</title>' });
      else void req.abort('blockedbyclient');
    });
    await page.goto(url);
    await page.evaluate(async ({ lookupSchema, surveyInput, question, alternatePath }) => {
      const model = document.modelContext;
      if (!model) throw new Error('WebMCP unavailable.');
      const state: SurveyFixture = {
        session: 'local-session-A', duplicate: false, unknown: false, reads: [], writes: [], photos: {}, submissions: 0,
      };
      window.__surveyFixture = state;
      await model.registerTool({ name: 'read_form', description: 'Read the current form.', inputSchema: lookupSchema,
        annotations: { readOnlyHint: true }, execute: (args) => {
          state.reads.push(args);
          return { formSessionId: state.session, privateNote: 'fixture-read-private-marker', questions: [
            { kind: 'page', questions: [{ kind: 'group', questions: [
              question, ...(state.duplicate ? [{ ...question, path: alternatePath }] : []),
            ] }] },
            { kind: 'repeat', instances: [{ questions: [{ ...question, path: '/fixture/repeat/photo' }] }] },
          ] };
        },
      });
      await model.registerTool({ name: 'apply_answers', description: 'Apply answers to the local form.',
        inputSchema: surveyInput, execute: (args) => {
          state.writes.push(args);
          if (!('formSessionId' in args) || args.formSessionId !== state.session || !('answers' in args) ||
              !Array.isArray(args.answers) || args.answers.length !== 1) throw new Error('Invalid fixture arguments.');
          const [{ path, value }] = args.answers;
          if (state.unknown) return { ok: true, echoed: value };
          if (state.photos[path]) return { status: 'failed', results: [
            { path, status: 'rejected', mutation: 'not_modified', code: 'IMAGE_NOT_EMPTY_OR_BUSY' },
          ] };
          state.photos[path] = value.data;
          return { status: 'completed', results: [{ path, status: 'applied', validation: 'valid', mutation: 'modified' }] };
        },
      });
      for (const name of ['preview_submission', 'submit_form']) await model.registerTool({
        name, description: name, inputSchema: lookupSchema, execute: () => { state.submissions++; return 'unexpected'; },
      });
    }, { lookupSchema, surveyInput, question: { ...photoField, label }, alternatePath });
    await waitForAttachedTabTools(sidebar, 4);
    const bytes = await sharp({ create: { width: 90, height: 25, channels: 3, background: '#9c1010' } })
      .jpeg().withMetadata({ orientation: 6, exif: { IFD0: { Copyright: 'fixture-original-not-preview' } } }).toBuffer();
    const file = { name: 'original.jpg', mediaType: 'image/jpeg', data: bytes.toString('base64') };
    const sendPhoto = async (reuse: boolean) => {
      if (reuse) await clickOrThrow(sidebar, `button[aria-label="Use ${file.name} again"]`);
      await chooseImageUse(sidebar, 'submit');
      await submitPromptInSidebar(sidebar, prompt);
    };
    await addImage(sidebar, file);
    await sidebar.waitForSelector('.attachment[data-status="ready"]');
    enqueue();
    await sendPhoto(false);
    const card = await readPermissionCard(sidebar);
    assert.equal(card.toolName, 'apply_answers');
    assert.equal(await sidebar.$eval('.tool-permission-card__target span', (el) => el.textContent), origin);
    const details = await sidebar.$eval('.original-image-consent', (el) => el.textContent ?? '');
    for (const part of [label, photoField.path, file.name, bytes.length.toLocaleString()]) assert.ok(details.includes(part));
    assert.deepEqual(await page.evaluate(() => window.__surveyFixture.reads), [{}]);
    assert.equal(await page.evaluate(() => window.__surveyFixture.writes.length), 0);
    const request = server.chatRequests[0];
    assert.equal(request.attachments, undefined);
    assert.equal(request.imageSubmission?.mode, 'submit');
    assert.deepEqual(request.tools?.map((tool) => tool.name), ['_0_apply_answers']);
    await clickOrThrow(sidebar, SELECTORS.permissionAllow);
    await finished('The page confirmed that');
    assert.deepEqual(await page.evaluate(() => window.__surveyFixture.reads), [{}, {}]);
    assert.deepEqual(await page.evaluate(() => window.__surveyFixture.writes[0]), {
      formSessionId: 'local-session-A',
      answers: [{ path: photoField.path, value: { kind: 'image', ...file, width: 25, height: 90 } }],
    });

    // Use the same photo from this chat. A different form session invalidates a pending permission.
    enqueue();
    await sendPhoto(true);
    await readPermissionCard(sidebar);
    await page.evaluate(() => { window.__surveyFixture.session = 'local-session-B'; });
    await clickOrThrow(sidebar, SELECTORS.permissionAllow);
    await finished('The form, target document or photo question changed.');
    assert.equal(await page.evaluate(() => window.__surveyFixture.writes.length), 1);

    enqueue();
    await sendPhoto(true);
    await readPermissionCard(sidebar);
    await clickOrThrow(sidebar, SELECTORS.permissionDeny);
    await finished('Permission denied. No photo was sent');
    assert.equal(await page.evaluate(() => window.__surveyFixture.writes.length), 1);

    await page.evaluate((path) => { window.__surveyFixture.photos[path] = 'existing-private-photo'; }, photoField.path);
    enqueue();
    await sendPhoto(true);
    await readPermissionCard(sidebar);
    await clickOrThrow(sidebar, SELECTORS.permissionUntilClose);
    await finished('No photo was replaced.');
    assert.equal(await page.evaluate((path) => window.__surveyFixture.photos[path], photoField.path), 'existing-private-photo');
    assert.equal(await page.evaluate(() => window.__surveyFixture.writes.length), 2);

    await page.evaluate(() => { window.__surveyFixture.duplicate = true; window.__surveyFixture.unknown = true; });
    enqueue();
    const beforeChoice = server.chatRequests.length;
    await sendPhoto(true);
    const picker = '[aria-label="Choose a survey photo question"]';
    await sidebar.waitForSelector(picker);
    assert.equal(server.chatRequests.length, beforeChoice);
    await clickOrThrow(sidebar, `${picker} button`, `${label} (${alternatePath})`);
    await finished('its outcome is unconfirmed');
    assert.equal(await page.evaluate(() => window.__surveyFixture.writes.length), 3);
    assert.ok(JSON.stringify(await page.evaluate(() => window.__surveyFixture.writes.at(-1))).includes(alternatePath));

    enqueue(true);
    await page.evaluate(() => { window.__surveyFixture.duplicate = false; });
    await sendPhoto(true);
    await finished('did not request exactly one write');
    assert.equal(await page.evaluate(() => window.__surveyFixture.writes.length), 3);
    assert.equal(await page.evaluate(() => window.__surveyFixture.submissions), 0);
    assert.ok((await page.evaluate(() => window.__surveyFixture.reads)).every((args) => Object.keys(args).length === 0));
    assert.ok(!await sidebar.evaluate((claim) => document.body.innerText.includes(claim), modelClaim));
    const modelRequests = JSON.stringify(server.chatRequests);
    for (const privateData of [file.data, 'fixture-read-private-marker', 'local-session-A', 'existing-private-photo', alternatePath]) {
      assert.ok(!modelRequests.includes(privateData), 'no raw form information, receipt or image data in the model request');
    }
    assert.equal(server.pendingReplyCount(), 0);
  } finally {
    await session.close();
  }
});
