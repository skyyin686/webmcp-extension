/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { streamText } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { appendTurnMessages, buildTools } from '../../server/tools.ts';
import { isSurveyDeployment, parseSurveyDeployments } from '../../shared/survey123Deployments.ts';
import { buildToolDecls } from '../../extension/sidepanel/services/toolEncoder.js';
import {
  matchSurveyPhotos, namedPhotoQuestion, prepareSurveyPhotos, readSurveySnapshot, surveyMatchingMessage, surveyMatchingTool, surveyPhotoConsent, surveyPhotoReceipt,
  surveyToolPairs, writeSurveyPhoto, type SurveyPhotoBatch,
} from '../../extension/sidepanel/services/survey123ImageAdapter.js';
import { photoField, surveyInput, surveyTools, surveyValue } from '../survey123Fixtures.js';
import { makeImage, paddedPng } from '../imageFixtures.js';
import type { AttachmentSummary } from '../../extension/sidepanel/types/index.js';

test('Survey123 compatibility is opt-in per HTTPS origin and optional segment prefix', () => {
  const allow = parseSurveyDeployments('https://one.invalid:8443/forms/a, https://two.invalid');
  const matches = (url: string) => isSurveyDeployment(allow, new URL(url));
  for (const url of ['https://one.invalid:8443/forms/a', 'https://one.invalid:8443/forms/a/photo', 'https://two.invalid/other']) {
    assert.equal(matches(url), true);
  }
  for (const url of ['https://one.invalid/forms/a', 'http://one.invalid:8443/forms/a', 'https://other.invalid:8443/forms/a',
    'https://one.invalid:8443/forms/ab', 'https://one.invalid:8443/forms/a/%252e%252e/other']) assert.equal(matches(url), false);
  assert.equal(isSurveyDeployment(parseSurveyDeployments(), new URL('https://two.invalid')), false);
  for (const config of ['http://one.invalid', 'https://*.invalid', 'https://x.invalid/a?b=c',
    'https://user@x.invalid', 'https://x.invalid/a/../b', 'https://x.invalid/a%2fb']) {
    assert.throws(() => parseSurveyDeployments(config), /exact HTTPS/);
  }
});

test('only the complete Survey123 union and an empty read-only lookup in the same frame form a candidate', () => {
  assert.deepEqual(surveyToolPairs(surveyTools).map(({ frameId }) => frameId), [0]);
  const [writer, reader] = surveyTools;
  for (const readers of [[], [{ ...reader, frameId: 3 }], [{ ...reader, readOnlyHint: false }],
    [{ ...reader, consequentialHint: true }], [{ ...reader, inputSchema: { type: 'object', required: ['image'] } }]]) {
    assert.deepEqual(surveyToolPairs([writer, ...readers]), []);
  }
  for (const change of ['three-fields', 'duplicate-image', 'no-path', 'different-mime']) {
    const schema = structuredClone(surveyInput);
    const item = schema.properties.answers.items;
    if (change === 'three-fields') item.properties.value.oneOf = [{ ...surveyValue, required: ['name', 'mediaType', 'data'] }];
    if (change === 'duplicate-image') item.properties.value.oneOf.push(surveyValue);
    if (change === 'no-path') item.required = ['value'];
    if (change === 'different-mime') item.properties.value.oneOf = [{
      ...surveyValue, properties: { ...surveyValue.properties, mediaType: { enum: ['image/svg+xml'] } },
    }];
    assert.deepEqual(surveyToolPairs([{ ...writer, inputSchema: schema }, reader]), [], change);
  }
  assert.equal(buildToolDecls(surveyTools).length, 4);
  assert.deepEqual(buildToolDecls(surveyTools, [{ id: 'att_test', name: 'a.png' }], true), [],
    'unmarked unions do not become generic image fields');
});

test('a literal quoted destination names a Survey123 photo question, not a request to extract text or submit the survey', () => {
  const text = '把这张图片填写到“路灯整体照片”这一题中';
  assert.equal(namedPhotoQuestion(text), '路灯整体照片');
  for (const other of ['把图片中的文字填写到“路灯整体照片”这一题中', `${text}，并提交调查`, `不要${text}`]) {
    assert.equal(namedPhotoQuestion(other), undefined);
  }
});

test('only literal ordinary writable Image questions are offered, not repeats, notes, stale forms or inferred paths', () => {
  const snapshot = { formSessionId: 'session', questions: [{ kind: 'page', questions: [{ kind: 'group', questions: [
    photoField, { ...photoField, path: '/disabled', enabled: false }, { ...photoField, path: '/readonly', readOnly: true },
    { ...photoField, path: '/camera-only', canFill: false }, { ...photoField, path: '/signature', type: 'esriQuestionTypeSignature' },
    { ...photoField, path: '/repeat/field', repeat: { instanceId: 'row' } }, { ...photoField, path: undefined },
    { kind: 'repeat', instances: [{ questions: [photoField] }] }, { kind: 'note', questions: [photoField] },
  ] }] }] };
  for (const raw of [snapshot, JSON.stringify(snapshot), { structuredContent: snapshot },
    JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(snapshot) }] })]) {
    assert.deepEqual(readSurveySnapshot(raw), { formSessionId: 'session', questions: [{ label: photoField.label, path: photoField.path }] });
  }
  for (const raw of [null, {}, { ...snapshot, formSessionId: '' }, { ...snapshot, writeUnavailableReason: 'read-only' },
    { ...snapshot, questions: [photoField, photoField] }, { isError: true, structuredContent: snapshot }]) {
    assert.throws(() => readSurveySnapshot(raw), /No image was sent/);
  }
});

const photoConfirmation = (name: string) => ({
  label: photoField.label, currentValueFormat: 'attachment-filenames',
  currentValue: ['old front.jpg', 'old side.png'], proposedValue: [name],
  token: 'opaque+fixture/token==', expiresAt: new Date(Date.now() + 60_000).toISOString(),
});
const confirmationReceipt = (overwriteConfirmation: unknown, formSessionId = 'session') => ({
  formSessionId, status: 'confirmation_required', results: [{
    path: photoField.path, status: 'confirmation_required', mutation: 'not_modified', code: 'OVERWRITE_CONFIRMATION_REQUIRED',
    overwriteConfirmation,
  }],
});

test('business receipts distinguish a complete replacement preview, a busy field and uncertain outcomes', () => {
  const row = { path: photoField.path, status: 'applied', validation: 'valid', mutation: 'modified' };
  const result = { formSessionId: 'session', status: 'completed', results: [row] };
  const outcome = (raw: unknown) => surveyPhotoReceipt(raw, photoField.path, 'session');
  assert.equal(outcome(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(result) }] })), 'filled');
  const refused = { status: 'failed', results: [{ ...row, status: 'rejected', mutation: 'not_modified', code: 'IMAGE_NOT_EMPTY_OR_BUSY' }] };
  assert.equal(outcome(refused), 'occupied');
  assert.equal(outcome({ isError: true, structuredContent: refused }), 'occupied');
  const confirmation = photoConfirmation('replacement.png');
  assert.deepEqual(outcome({ structuredContent: confirmationReceipt(confirmation) }), {
    kind: 'confirmation_required', label: photoField.label, token: confirmation.token,
    preview: { currentFiles: confirmation.currentValue, proposedFile: 'replacement.png', expiresAt: Date.parse(confirmation.expiresAt) },
  });
  for (const bad of [undefined, null, { ...confirmation, token: ' ' }, { ...confirmation, currentValue: [] },
    { ...confirmation, currentValue: ['ok.jpg', { data: 'bad' }] }, { ...confirmation, proposedValue: [] },
    { ...confirmation, proposedValue: ['one.png', 'two.png'] }, { ...confirmation, currentValueFormat: 'answer-control' },
    { ...confirmation, expiresAt: 'not a timestamp' }]) assert.equal(outcome(confirmationReceipt(bad)), 'replacement-unavailable');
  assert.equal(outcome(confirmationReceipt({ ...confirmation, expiresAt: new Date(0).toISOString() })), 'replacement-expired');
  assert.equal(outcome(confirmationReceipt(confirmation, 'wrong-session')), 'unknown');
  assert.equal(outcome({ isError: true, structuredContent: confirmationReceipt(confirmation) }), 'unknown');
  const preview = confirmationReceipt(confirmation);
  for (const change of [{ path: '/elsewhere' }, { repeatInstanceId: '1' }, { mutation: 'unknown' }, { mayHaveChanged: true }]) {
    assert.equal(outcome({ ...preview, results: [{ ...preview.results[0], ...change }] }), 'unknown');
  }
  for (const [code, expected] of [['OVERWRITE_CONFIRMATION_INVALID', 'replacement-invalid'], ['OVERWRITE_CONFIRMATION_CHANGED', 'replacement-invalid'],
    ['OVERWRITE_CONFIRMATION_EXPIRED', 'replacement-expired']]) {
    assert.equal(outcome({ ...refused, results: [{ ...refused.results[0], code }] }), expected);
  }
  assert.equal(outcome({ status: 'failed', results: [{ path: row.path, status: 'rejected', mutation: 'not_modified' }] }), 'rejected');
  for (const raw of [{ ok: true }, null, 'not JSON', { ...result, formSessionId: 'stale' }, { ...result, status: 'partial' },
    { ...result, results: [{ ...row, path: '/other' }] }, { ...result, results: [{ ...row, validation: 'invalid' }] },
    { ...result, results: [row, row] }, { isError: true, structuredContent: result }]) assert.equal(outcome(raw), 'unknown');
  assert.equal(surveyPhotoReceipt(result, row.path, 'session', { type: 'number' }), 'unknown');
});

test('only unresolved photos need a decision; a local choice cannot steal an already matched question', async () => {
  const target = { documentId: 'doc', origin: 'https://survey.invalid', pathname: '/survey' };
  const localImage = { original: new Blob(['local']), mediaType: 'image/png' as const, width: 1, height: 1 };
  const batch: SurveyPhotoBatch = {
    ...surveyToolPairs(surveyTools)[0], tabId: 1, target, top: target, formSessionId: 'session',
    files: ['overview.png', 'plate.png', 'damage.png'].map((name) => ({
      id: `att_${crypto.randomUUID()}`, name, size: 1, localImage, use: 'submit',
    })),
    questions: ['Overview', 'Plate', 'Damage'].map((label, i) => ({ label, id: `q${i}`, path: `/private/${i}` })),
  };
  const signal = new AbortController().signal;
  const [a, b, c] = batch.files;
  const clear = { attachmentId: a.id, questionId: 'q0', basis: 'filename', quote: 'overview' };
  const other = { attachmentId: b.id, questionId: 'q1', basis: 'text', quote: 'plate' };
  const last = { attachmentId: c.id, questionId: 'q1', basis: 'text', quote: 'plate' };
  const request = { matches: [last, clear, other] };
  const answers = await matchSurveyPhotos(batch, request, ['plate'], async ({ photos, questions }) => {
    assert.deepEqual(photos.map((file) => file.id), [b.id, c.id], 'both claimants are ambiguous regardless of model order');
    assert.deepEqual(questions.map((q) => q.label), ['Plate', 'Damage']);
    return ['/private/2', null];
  }, signal);
  assert.deepEqual(answers?.map((row) => row.question?.label), ['Overview', 'Damage', undefined]);
  for (const paths of [['/private/0', null], ['/private/1', '/private/1'], []]) {
    await assert.rejects(matchSurveyPhotos(batch, request, ['plate'], async () => paths, signal), /different available question/);
  }
  assert.equal(await matchSurveyPhotos(batch, request, ['plate'], async () => null, signal), null);
  for (const invalid of [[clear, other], [clear, other, other], [clear, other, { ...last, attachmentId: 'read-only-id' }],
    [clear, other, { ...last, questionId: '/private/2' }], [clear, other, { ...last, overwriteToken: 'invented' }]]) {
    await assert.rejects(matchSurveyPhotos(batch, { matches: invalid }, [], async () => assert.fail('invalid plan'), signal), /invalid photo matching plan/);
  }
  const unsupported = { matches: [clear, { ...other, basis: 'image', quote: '' }, { ...last, questionId: 'q2', quote: 'not in prompt' }] };
  await matchSurveyPhotos(batch, unsupported, ['plate'], async ({ photos }) => {
    assert.deepEqual(photos.map((file) => file.id), [b.id, c.id], 'withheld pixels and invented text do not support automatic matches');
    return [null, null];
  }, signal);
});

test('the provider SDK accepts a batch matching call using only scoped labels, selected IDs and allowed vision input', async () => {
  const copy = await makeImage();
  const target = { origin: 'https://survey.invalid', pathname: '/survey', documentId: 'local-document' };
  const batch: SurveyPhotoBatch = {
    ...surveyToolPairs(surveyTools)[0], tabId: 1, target, top: target, formSessionId: 'local-form-secret',
    files: ['readable.png', 'L001.png'].map((name, i) => ({
      id: `att_${crypto.randomUUID()}`, name, size: 40, use: i ? 'submit' : 'both',
      localImage: { original: new Blob(['private original']), mediaType: copy.mediaType, width: copy.width, height: copy.height },
    })),
    questions: ['Overall photo', 'Asset L001'].map((label, i) => ({ id: `q${i}`, label, path: `/private/${i}` })),
  };
  const declared = surveyMatchingTool(batch);
  const args = { matches: batch.files.map((file, i) => ({ attachmentId: file.id, questionId: batch.questions[i].id,
    basis: i ? 'filename' : 'image', quote: i ? 'L001' : '' })) };
  let wire = '';
  const model = createGoogleGenerativeAI({ apiKey: 'fixture', fetch: async (_url, init) => {
    wire = String(init?.body);
    return new Response(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [
      { functionCall: { name: declared.name, args } },
    ] }, finishReason: 'STOP' }] })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  } })('gemini-3.6-flash');
  const result = streamText({ model, tools: buildTools([declared]), maxRetries: 0, messages: appendTurnMessages([], {
    message: surveyMatchingMessage('Fill the photo fields.', batch),
    attachments: [{ ...copy, name: batch.files[0].name, attachmentId: batch.files[0].id }],
    imageSubmission: { mode: 'both', files: batch.files.map(({ id, name }) => ({ id, name })) },
  }) });
  for await (const part of result.fullStream) assert.notEqual(part.type, 'error');
  const calls = await result.toolCalls;
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].invalid);
  assert.deepEqual(calls[0].input, args);
  assert.ok(wire.includes(copy.data) && wire.includes('Asset L001'));
  for (const hidden of [batch.formSessionId, '/private/', 'private original', 'overwriteToken', 'apply_answers']) assert.ok(!wire.includes(hidden));
});

test('adapter pins both photo writes to the selected frame, form, question and original, including after approval', async (t) => {
  const topUrl = 'https://host.invalid/surveys/a';
  const frameUrl = 'https://embedded.invalid:8443/forms/a/photo';
  const deployments = parseSurveyDeployments('https://host.invalid/surveys,https://embedded.invalid:8443/forms/a');
  const pairs = surveyToolPairs(surveyTools.map((tool) => ({ ...tool, frameId: 8 })));
  const image = await makeImage('png', 2048, 1);
  const padded = paddedPng(image, 1024 * 1024);
  const blob = new Blob([Buffer.from(padded.data, 'base64')], { type: image.mediaType });
  const file: AttachmentSummary = { id: `att_${crypto.randomUUID()}`, name: image.name, size: 80,
    preview: { url: 'blob:local-preview', width: 100, height: 1 },
    localImage: { original: blob, width: 2048, height: 1, mediaType: image.mediaType } };
  const savedChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  const savedBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  const frame = { url: frameUrl, documentId: 'frame-doc', errorOccurred: false, documentLifecycle: 'active' };
  const top = { ...frame, url: topUrl, documentId: 'top-doc' };
  const form = { formSessionId: 'fixture-session', questions: [photoField] };
  const writerReplies: unknown[] = [];
  let onRead: (() => void) | undefined;
  const messages: Array<{ action: string; name: string; inputArgs: Record<string, unknown>; privateContent?: boolean }> = [];
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: {
    webNavigation: { getFrame: async ({ frameId }: { frameId: number }) => frameId === 0 ? top : frame },
    runtime: { onMessage: { addListener() {}, removeListener() {} } },
    tabs: { sendMessage: async (tabId: number, msg: typeof messages[number], options: chrome.tabs.MessageSendOptions) => {
      assert.equal(tabId, 1);
      assert.deepEqual(options, { frameId: 8, documentId: 'frame-doc' });
      assert.equal(msg.action, 'EXECUTE_TOOL', 'no cross-document result lookup');
      assert.equal(msg.privateContent, true, 'reads, first writes and replacements all use the redacted transport');
      messages.push(msg);
      if (msg.name === 'read_form') {
        assert.deepEqual(msg.inputArgs, {});
        onRead?.();
        return JSON.stringify(form);
      }
      return writerReplies.shift() ?? null;
    } },
  } });
  let decoded = 0;
  Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: async (source: Blob) => {
    assert.equal(source, blob);
    decoded++;
    return { width: 2048, height: 1, close() {} };
  } });
  const signal = new AbortController().signal;
  const prepare = async (files = [file], allow = deployments) => {
    const batch = await prepareSurveyPhotos(pairs, allow, 1, files, photoField.label, signal);
    if (!batch) return undefined;
    const matches = await matchSurveyPhotos(batch, { matches: [{
      attachmentId: file.id, questionId: batch.questions[0].id, basis: 'text', quote: photoField.label,
    }] }, [photoField.label], async () => { throw new Error('a unique label needs no question picker'); }, signal);
    assert.ok(matches?.[0].question);
    return { ...batch, file: matches[0].file, ...matches[0].question };
  };
  let dispatches = 0;
  const dispatch = () => { dispatches++; };
  const noPrompt = async (): Promise<boolean> => assert.fail('No valid replacement preview should need approval here.');
  try {
    for (const bad of [
      { ...file, localImage: { ...file.localImage!, original: new Blob([blob, 'X']) } },
      { ...file, localImage: { ...file.localImage!, width: 2049 } },
    ]) await assert.rejects(prepare([bad]), /1 MiB and 2048/);
    await assert.rejects(prepare([file, file]), /distinct original photos/);
    assert.equal(await prepare([file], [deployments[1]]), undefined, 'an unapproved embedder must not activate the adapter');
    for (const url of ['https://other.invalid/forms/a/photo', 'https://embedded.invalid/forms/a/photo',
      'https://embedded.invalid:8443/forms/ab']) {
      frame.url = url;
      assert.equal(await prepare(), undefined);
    }
    frame.url = frameUrl;
    assert.equal(messages.length, 0, 'no metadata or image call on an out-of-scope deployment');
    const plan = await prepare();
    assert.ok(plan);
    const consent = surveyPhotoConsent(plan);
    assert.equal(consent.origin, new URL(frameUrl).origin);
    assert.equal(consent.originals?.[0].size, blob.size);
    assert.ok(!JSON.stringify(consent).includes(image.data));
    assert.equal(decoded, 0, 'preparation and consent do not encode or decode the original');
    assert.equal(await writeSurveyPhoto(plan, signal, dispatch, noPrompt), 'unknown');
    assert.equal(dispatches, 1);
    assert.equal(decoded, 1);
    const writes = () => messages.filter((message) => message.name === 'apply_answers');
    assert.equal(writes().length, 1);
    const args = writes()[0].inputArgs;
    assert.equal(args.formSessionId, form.formSessionId);
    assert.deepEqual(Object.keys(args).sort(), ['answers', 'formSessionId']);
    assert.ok(Array.isArray(args.answers) && args.answers.length === 1);
    assert.deepEqual(Object.keys(args.answers[0]).sort(), ['path', 'value']);
    const sent = args.answers[0].value;
    assert.deepEqual(Object.keys(sent).sort(), ['data', 'height', 'kind', 'mediaType', 'name', 'width']);
    assert.ok(sent.data === padded.data && sent.width === 2048 && sent.height === 1);
    assert.equal(args.answers[0].path, photoField.path);
    for (const change of ['session', 'document', 'origin', 'top-document', 'question'] as const) {
      const next = await prepare();
      assert.ok(next);
      if (change === 'session') form.formSessionId = 'changed';
      if (change === 'document') frame.documentId = 'reloaded';
      if (change === 'origin') frame.url = 'https://other.invalid/forms/a';
      if (change === 'top-document') top.documentId = 'reloaded';
      if (change === 'question') form.questions = [{ ...photoField, canFill: false }];
      await assert.rejects(writeSurveyPhoto(next, signal, dispatch, noPrompt), /changed/);
      frame.url = frameUrl;
      frame.documentId = 'frame-doc';
      top.documentId = 'top-doc';
      form.formSessionId = 'fixture-session';
      form.questions = [photoField];
    }
    assert.equal(writes().length, 1);
    assert.equal(dispatches, 1);

    const c = photoConfirmation(file.name);
    const preview = confirmationReceipt(c, form.formSessionId);
    for (const change of ['session', 'top-document', 'frame-document', 'frame-origin', 'question']) {
      const before = writes().length;
      writerReplies.push(preview);
      await assert.rejects(writeSurveyPhoto(plan, signal, dispatch, async () => {
        if (change === 'session') form.formSessionId = 'changed';
        if (change === 'top-document') top.documentId = 'reloaded';
        if (change === 'frame-document') frame.documentId = 'reloaded';
        if (change === 'frame-origin') frame.url = 'https://other.invalid/forms/a';
        if (change === 'question') form.questions = [{ ...photoField, canFill: false }];
        return true;
      }), /changed/);
      assert.equal(writes().length, before + 1, `no replacement IPC after a change to ${change}`);
      frame.url = frameUrl;
      frame.documentId = 'frame-doc';
      top.documentId = 'top-doc';
      form.formSessionId = 'fixture-session';
      form.questions = [photoField];
    }
    for (const invalid of [{ ...c, label: 'different field' }, { ...c, proposedValue: ['different.png'] }]) {
      writerReplies.push(confirmationReceipt(invalid, form.formSessionId));
      assert.equal(await writeSurveyPhoto(plan, signal, dispatch, noPrompt), 'replacement-unavailable');
    }
    const beforeStop = writes().length;
    const stop = new AbortController();
    writerReplies.push(preview);
    await assert.rejects(writeSurveyPhoto(plan, stop.signal, dispatch, async () => { stop.abort(); return true; }), { name: 'AbortError' });
    assert.equal(writes().length, beforeStop + 1);

    writerReplies.push(preview, preview);
    let prompts = 0;
    assert.equal(await writeSurveyPhoto(plan, signal, dispatch, async (details) => {
      prompts++;
      assert.ok(!JSON.stringify(details).includes(c.token));
      return true;
    }), 'replacement-invalid', 'a second preview never starts another overwrite cycle');
    assert.equal(prompts, 1);
    assert.deepEqual(writes().at(-1)?.inputArgs, {
      ...args, answers: [{ ...args.answers[0], overwriteToken: c.token }],
    });
    assert.equal(writes().length, beforeStop + 3);

    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    writerReplies.push(preview);
    const beforeExpiry = writes().length;
    assert.equal(await writeSurveyPhoto(plan, signal, dispatch, async () => {
      onRead = () => { now = Date.parse(c.expiresAt); }; // Expire during the last form check, not before the click.
      return true;
    }), 'replacement-expired');
    assert.equal(writes().length, beforeExpiry + 1);
  } finally {
    for (const [key, descriptor] of [['chrome', savedChrome], ['createImageBitmap', savedBitmap]] as const) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
