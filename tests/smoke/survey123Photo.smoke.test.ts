/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createSmokeSession, smokeSkipReason } from './chromeHarness.js';
import { addImage, addImages, chooseImageUse, clickOrThrow, readPermissionCard, SELECTORS, SIDEBAR_POLLING, submitPromptInSidebar, waitForAttachedTabTools } from './sidePanelHelpers.js';
import { lookupSchema, modelPhotoQuestions, photoField, surveyInput } from '../survey123Fixtures.js';
import { makeImage, withPngChunk } from '../imageFixtures.js';
import { validateAttachments } from '../../shared/attachments.ts';

interface SurveyFixture {
  session: string;
  duplicate: boolean;
  unknown: boolean;
  extraQuestions: Array<typeof photoField>;
  reads: object[];
  writes: object[];
  photos: Record<string, string>;
  submissions: number;
}

declare global {
  interface Window { __surveyFixture: SurveyFixture }
}

test('Smoke - pair photos with pinned Survey123 fields, never overwrite or submit, and show only verified results', {
  skip: smokeSkipReason(), timeout: 90_000,
}, async (t) => {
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
      { name: 'match_survey_photos', args: { matches: [{
        attachmentId: body.imageSubmission?.files[0].id, questionId: modelPhotoQuestions(body.message)[0].id, basis: 'text', quote: label,
      }] } },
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
        session: 'local-session-A', duplicate: false, unknown: false, extraQuestions: [], reads: [], writes: [], photos: {}, submissions: 0,
      };
      window.__surveyFixture = state;
      await model.registerTool({ name: 'read_form', description: 'Read the current form.', inputSchema: lookupSchema,
        annotations: { readOnlyHint: true }, execute: (args) => {
          state.reads.push(args);
          return { formSessionId: state.session, privateNote: 'fixture-read-private-marker', questions: [
            { kind: 'page', questions: [{ kind: 'group', questions: [
              question, ...(state.duplicate ? [{ ...question, path: alternatePath }] : []), ...state.extraQuestions,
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
    assert.deepEqual(request.tools?.map((tool) => tool.name), ['match_survey_photos']);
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
    const picker = '[aria-label="Match survey photos"]';
    await sidebar.waitForSelector(picker);
    assert.equal(server.chatRequests.length, beforeChoice + 1, 'only the local matching tool was requested');
    await sidebar.select(`${picker} select`, alternatePath);
    await clickOrThrow(sidebar, `${picker} button`, 'Use these matches');
    await finished('its outcome is unconfirmed');
    assert.equal(await page.evaluate(() => window.__surveyFixture.writes.length), 3);
    assert.ok(JSON.stringify(await page.evaluate(() => window.__surveyFixture.writes.at(-1))).includes(alternatePath));

    enqueue(true);
    await page.evaluate(() => { window.__surveyFixture.duplicate = false; });
    await sendPhoto(true);
    await finished('did not return exactly one photo matching plan');
    assert.equal(await page.evaluate(() => window.__surveyFixture.writes.length), 3);
    assert.equal(await page.evaluate(() => window.__surveyFixture.submissions), 0);
    assert.ok((await page.evaluate(() => window.__surveyFixture.reads)).every((args) => Object.keys(args).length === 0));
    assert.ok(!await sidebar.evaluate((claim) => document.body.innerText.includes(claim), modelClaim));
    const modelRequests = JSON.stringify(server.chatRequests);
    for (const privateData of [file.data, 'fixture-read-private-marker', 'local-session-A', 'existing-private-photo', alternatePath]) {
      assert.ok(!modelRequests.includes(privateData), 'no raw form information, receipt or image data in the model request');
    }
    assert.equal(server.pendingReplyCount(), 0);

    await t.test('ten photos selected together write one original at a time; an eleventh does not enter the draft', async () => {
      const extraLabels = Array.from({ length: 7 }, (_, i) => `pole-${i + 1}`);
      const fields = [
        { ...photoField, label: 'Asset L001', path: '/fixture/asset_plate' },
        { ...photoField, label },
        { ...photoField, label: 'Broken lamp cover', path: '/fixture/lamp_damage' },
        ...extraLabels.map((label) => ({ ...photoField, label, path: `/fixture/${label}` })),
      ];
      await page.evaluate((fields) => {
        window.__surveyFixture.unknown = false;
        window.__surveyFixture.extraQuestions = fields;
      }, fields.filter((q) => q.path !== photoField.path));
      const names = ['asset-L001.png', 'overview.png', 'close-up.png', ...extraLabels.map((label) => `${label}.png`)];
      const files = await Promise.all(names.map(async (name, i) => ({
        ...withPngChunk(await makeImage('png', 7 + i, 9), 'tEXt', new TextEncoder().encode(`Title\0private-${i}`)), name,
      })));
      const before = await page.evaluate(() => window.__surveyFixture.writes.length);
      const beforeRequests = server.chatRequests.length;
      await addImages(sidebar, files);
      await sidebar.waitForFunction(() => document.querySelectorAll('.chat-bubble .attachment[data-status="ready"]').length === 10, SIDEBAR_POLLING);
      await addImage(sidebar, { ...files[0], name: 'extra.png' });
      await sidebar.waitForFunction(() => document.querySelector('.chat-bubble .attachment__error')?.textContent?.includes('at most 10'), SIDEBAR_POLLING);
      assert.equal(server.chatRequests.length, beforeRequests);
      for (const i of files.keys()) await chooseImageUse(sidebar, i === 2 ? 'both' : 'submit', i);
      server.enqueueReplies((body) => {
        const originals = body.imageSubmission!.files;
        const candidates = modelPhotoQuestions(body.message);
        const matches = fields.map((field, i) => ({
          attachmentId: originals[i].id, questionId: candidates.find((q) => q.label === field.label)!.id,
          basis: i === 1 ? 'text' : i === 2 ? 'image' : 'filename', quote: ['L001', 'overview.png', ''][i] ?? field.label,
        })).reverse();
        return { functionCalls: [{ name: 'match_survey_photos', args: { matches } }] };
      }, { text: modelClaim });
      await submitPromptInSidebar(sidebar, `Fill the ten questions. Put overview.png in ${label}.`);
      await finished('pole-7.png: The page confirmed that');
      const [planning, result] = server.chatRequests.slice(beforeRequests);
      assert.deepEqual(planning.tools?.map((tool) => tool.name), ['match_survey_photos']);
      const previews = validateAttachments(planning.attachments);
      assert.equal(previews.length, 1);
      const [copy] = previews;
      assert.ok(copy.kind === 'image' && copy.name === files[2].name && copy.attachmentId === planning.imageSubmission!.files[2].id);
      const paths = fields.map((field) => field.path);
      const writes = await page.evaluate((n) => window.__surveyFixture.writes.slice(n), before);
      assert.deepEqual(writes, files.map((f, i) => ({
        formSessionId: 'local-session-B', answers: [{ path: paths[i], value: f }],
      })));
      assert.equal(await page.evaluate((p) => window.__surveyFixture.photos[p], photoField.path), 'existing-private-photo');
      const statuses = JSON.stringify(result.toolResponses);
      assert.match(statuses, /filled.*occupied.*filled/);
      for (const data of [...files.map((f) => f.data), ...paths, 'local-session-B', 'fixture-read-private-marker', 'existing-private-photo']) {
        assert.ok(!JSON.stringify([planning, result]).includes(data), 'originals and private form data stay out of the model requests');
      }

      // A panel grant does not resolve an ambiguous proposal or turn a read-only attachment into an original.
      for (const [i, f] of files.slice(0, 3).entries()) {
        await clickOrThrow(sidebar, `button[aria-label="Use ${f.name} again"]`);
        await chooseImageUse(sidebar, i === 2 ? 'read' : 'submit', i);
      }
      server.enqueueReplies((body) => {
        const originals = body.imageSubmission!.files;
        assert.deepEqual(originals.map((f) => f.name), files.slice(0, 2).map((f) => f.name));
        const [input] = validateAttachments(body.attachments);
        assert.ok(input.kind === 'image' && input.name === files[2].name && !originals.some((f) => f.id === input.attachmentId));
        const q = modelPhotoQuestions(body.message)[0].id;
        return { functionCalls: [{ name: 'match_survey_photos', args: { matches: originals.map((f) => ({
          attachmentId: f.id, questionId: q, basis: 'text', quote: 'overview',
        })) } }] };
      }, { text: modelClaim });
      await submitPromptInSidebar(sidebar, 'Fill the overview and photo questions.');
      await sidebar.waitForSelector(picker);
      assert.equal(await sidebar.$$eval(`${picker} select`, (items) => items.length), 2);
      assert.equal(await page.evaluate(() => window.__surveyFixture.writes.length), before + files.length);
      await sidebar.select(`${picker} select[aria-label="Question for photo 1: ${files[0].name}"]`, fields[0].path);
      await sidebar.select(`${picker} select[aria-label="Question for photo 2: ${files[1].name}"]`, 'skip');
      await clickOrThrow(sidebar, `${picker} button`, 'Use these matches');
      await finished('overview.png: skipped.');
      assert.equal(await page.evaluate(() => window.__surveyFixture.writes.length), before + files.length + 1);
      assert.equal(await page.evaluate(() => window.__surveyFixture.submissions), 0);
      assert.equal(server.pendingReplyCount(), 0);
    });
  } finally {
    await session.close();
  }
});
