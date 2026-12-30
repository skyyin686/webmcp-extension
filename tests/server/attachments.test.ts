/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments.ts';
import { makeImage, paddedPng } from '../imageFixtures.js';

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

for (const vision of [true, false]) test(vision
  ? 'real server scopes pixels to one user message and its tool calls, bounds image storage and redacts logs'
  : 'a text-only tool model can submit by reference without obtaining pixels or enabling vision',
{ timeout: 90_000 }, async () => {
  const secret = 'private-attachment-sentinel';
  const fileName = 'private-sales.csv';
  const requests: Array<{ messages: Array<{ role: string; content: unknown }>; tools?: unknown[] }> = [];
  const nativeResults: Array<{ store: boolean; input: Array<{ type: string; call_id: string; output?: Array<{
    type: string; image_url?: string; text?: string;
  }> }> }> = [];
  let failNext = false;
  let callToolNext = false;
  let toolCallsNext: Array<{ id: string; name: string; input: string }> | undefined;
  const provider = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v1/responses') {
      nativeResults.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ type: 'response.completed', response: {} })}\n\n`);
      return;
    }
    requests.push(JSON.parse(body));
    if (failNext) {
      failNext = false;
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Provider error echoing ${secret}`, type: 'invalid_request_error' } }));
      return;
    }
    const text = JSON.stringify(requests.at(-1)?.messages).includes(secret) ? secret : 'Public response.';
    const calls = toolCallsNext ?? (callToolNext
      ? [{ id: 'private-call', name: 'page_tool', input: JSON.stringify({ value: secret }) }]
      : undefined);
    const delta = calls
      ? {
          role: 'assistant',
          tool_calls: calls.map((call, index) => ({
            index, id: call.id, type: 'function', function: { name: call.name, arguments: call.input },
          })),
        }
      : { role: 'assistant', content: text };
    const finish = calls ? 'tool_calls' : 'stop';
    callToolNext = false;
    toolCallsNext = undefined;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [part, finishReason] of [[delta, null], [{}, finish]] as const) {
      res.write(`data: ${JSON.stringify({
        id: 'test-completion', object: 'chat.completion.chunk', created: 1, model: 'attachment-test',
        choices: [{ index: 0, delta: part, finish_reason: finishReason }],
      })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  const providerUrl = await listen(provider);
  const reservation = http.createServer();
  const serverUrl = await listen(reservation);
  await close(reservation);
  const token = 'attachments-integration-test-token';
  const child = spawn(process.execPath, [path.join(process.cwd(), 'server', 'server.ts')], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: new URL(serverUrl).port,
      MODEL: 'openai:attachment-test',
      OPENAI_API_KEY: 'test-key-not-a-secret',
      OPENAI_BASE_URL: `${providerUrl}/v1`,
      WEBMCP_AUTH_TOKEN: token,
      WEBMCP_LOG_REDACT_BODIES: '0',
      ALLOWED_EXTENSION_ID: 'attachments-test',
      WEBMCP_IMAGE_INPUT: vision ? '1' : '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  const post = (body: Record<string, unknown>, endpoint = '/api/chat') => fetch(`${serverUrl}${endpoint}`, {
    method: 'POST',
    headers: {
      Origin: 'chrome-extension://attachments-test',
      'Content-Type': 'application/json',
      'X-WebMCP-Auth': token,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server did not start.\n${stdout}\n${stderr}`)), 15_000);
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
        if (stdout.includes('Backend model server listening')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited with ${code}.\n${stdout}\n${stderr}`));
      });
    });

    const tools = [{
      name: 'page_tool', description: 'A page tool',
      parameters: { type: 'object', properties: { value: { type: 'string' } } },
    }];
    const formToolTurn = async () => {
      const tool = { name: '_2_read_form', description: 'Read the form.', parameters: { type: 'object', properties: {} } };
      toolCallsNext = [{ id: 'form-read', name: tool.name, input: '{}' }];
      const start = await post({ chatId: 'form-media', message: 'Read the form once.', tools: [tool] });
      assert.match(await start.text(), /"done":true/);
      const photos = [await makeImage(), await makeImage('png', 8, 4, '#2744ff')];
      const response = { result: 'private-form-text-sentinel', formImages: photos.map((p, i) => ({
        ref: `/questions/${i}/images/0`, mediaType: p.mediaType, data: p.data,
      })) };
      const call = { id: 'form-read', name: tool.name, response };
      const send = (f: typeof call, extra = {}) => post({ chatId: 'form-media', toolResponses: [{ functionResponse: f }], ...extra });
      for (const f of [{ ...call, id: 'different' }, { ...call, name: '_1_read_form' }]) {
        const refused = await send(f);
        assert.equal(refused.status, 400);
        assert.match(await refused.text(), /pending read_form/);
      }
      const mixed = await send(call, { attachments: [photos[0]] });
      assert.equal(mixed.status, 400);
      assert.match(await mixed.text(), /not to tool results/);
      if (vision) {
        const damaged = Buffer.from(photos[0].data, 'base64');
        damaged[damaged.indexOf(Buffer.from('IDAT')) + 4] ^= 0xff;
        const refused = await send({ ...call, response: { ...response, formImages: [
          response.formImages[0], { ...response.formImages[1], data: damaged.toString('base64') },
        ] } });
        assert.equal(refused.status, 400);
        assert.match(await refused.text(), /questions\/1\/images\/0\. No form illustration batch was delivered/);
      }
      assert.equal(nativeResults.length, 0, 'no partial or unbound result reached the provider');
      const batch = await send(call, { attachmentChat: false }); // Nested pixels alone must trigger privacy.
      assert.equal(batch.status, vision ? 200 : 400);
      if (!vision) {
        assert.match(await batch.text(), /does not support images inside tool results\. No form illustration batch was delivered/);
        assert.equal(nativeResults.length, 0);
        return;
      }
      assert.match(await batch.text(), /"done":true/);
      assert.equal(nativeResults.length, 1);
      assert.equal(nativeResults[0].store, false);
      const item = nativeResults[0].input.find(p => p.type === 'function_call_output');
      assert.equal(item?.call_id, call.id);
      assert.deepEqual(item?.output?.filter(p => p.type === 'input_image').map(p => p.image_url), photos.map(p => `data:image/png;base64,${p.data}`));
      assert.ok(!item?.output?.some(p => p.text?.includes(photos[0].data)));
      const next = await post({ chatId: 'form-media', message: 'Continue without new images.' });
      assert.match(await next.text(), /"done":true/);
      assert.ok(JSON.stringify(requests.at(-1)).includes(response.result));
      assert.ok(!JSON.stringify(requests.at(-1)).includes(photos[0].data));
    };
    if (!vision) {
      const image = await makeImage();
      const blocked = await post({ chatId: 'no-vision', attachments: [image], tools });
      assert.equal(blocked.status, 400);
      assert.match(await blocked.text(), /Image input is not enabled/);
      assert.equal(requests.length, 0);
      const id = `att_${crypto.randomUUID()}`;
      toolCallsNext = [{ id: 'call-with-id', name: 'page_tool', input: JSON.stringify({ value: id }) }];
      const requested = await post({ chatId: 'no-vision', message: 'Submit this original.',
        imageSubmission: { mode: 'submit', files: [{ name: image.name, id }] }, tools });
      assert.equal(requested.status, 200);
      assert.match(await requested.text(), /call-with-id/);
      const continued = await post({ chatId: 'no-vision', toolResponses: [{
        functionResponse: { id: 'call-with-id', name: 'page_tool', response: { result: 'Website tool completed.' } },
      }], tools });
      assert.equal(continued.status, 200);
      assert.match(await continued.text(), /"done":true/);
      assert.equal(requests.length, 2);
      assert.ok(requests.every((request) => JSON.stringify(request).includes(id) && !JSON.stringify(request).includes(image.data)));
      await formToolTurn();
      return;
    }
    const publicReply = await post({ chatId: 'public', message: 'Public question.', attachments: [], tools });
    assert.match(await publicReply.text(), /Public response/);
    assert.ok(requests[0].tools?.length);

    const attachment = { name: fileName, mediaType: 'text/csv', text: `item,amount\n${secret},20` };
    callToolNext = true;
    const first = await post({ chatId: 'private', attachments: [attachment], tools });
    assert.equal(first.status, 200);
    const firstBody = await first.text();
    const finalLine = firstBody.trim().split('\n').at(-1)!;
    assert.deepEqual(JSON.parse(finalLine).functionCalls, [{ id: 'private-call', name: 'page_tool', args: { value: secret } }]);
    assert.ok(requests[1].tools?.length);
    assert.ok(JSON.stringify(requests[1].messages).includes(attachment.text.replace('\n', '\\n')));

    const toolResponses = [{
      functionResponse: { id: 'private-call', name: 'page_tool', response: { result: `Tool result: ${secret}` } },
    }];
    const continued = await post({ chatId: 'private', attachmentChat: true, toolResponses, tools });
    assert.equal(continued.status, 200);
    assert.match(await continued.text(), /private-attachment-sentinel/);
    assert.ok(requests[2].tools?.length);
    assert.match(JSON.stringify(requests[2].messages.filter((message) => message.role === 'tool')), /Tool result: private-attachment-sentinel/);

    const second = await post({ chatId: 'private', message: 'Private follow-up.', attachmentChat: false, tools });
    assert.match(await second.text(), /private-attachment-sentinel/);
    assert.ok(requests[3].tools?.length, 'file chats retain tools on follow-up turns');
    const userHistory = requests[3].messages.filter((message) => message.role === 'user');
    assert.equal(userHistory.filter((message) => JSON.stringify(message.content).includes(fileName)).length, 1);
    assert.ok(JSON.stringify(userHistory).includes('Private follow-up.'));

    for (const invalid of [
      { ...attachment, text: 'a'.repeat(MAX_ATTACHMENT_BYTES + 1) },
      { ...attachment, mediaType: 'image/png' },
      { name: fileName, mediaType: 'text/csv' },
    ]) {
      const response = await post({ attachments: [invalid] });
      assert.equal(response.status, 400);
      await response.text();
    }
    assert.equal(requests.length, 4, 'invalid attachments must never reach the provider');
    const mixed = await post({ chatId: 'private', attachments: [attachment], toolResponses });
    assert.equal(mixed.status, 400);
    assert.match(await mixed.text(), /not to tool results/);

    failNext = true;
    const failure = await post({ chatId: 'private', message: 'Private failing question.' });
    const failureBody = await failure.text();
    assert.match(failureBody, /"error":/);
    assert.doesNotMatch(failureBody, new RegExp(secret));

    const image = { ...await makeImage(), name: 'private-diagram.png' };
    callToolNext = true;
    const imageReply = await post({ chatId: 'image-chat', message: 'Inspect the diagram', attachments: [image, attachment], tools });
    assert.equal(imageReply.status, 200);
    assert.match(await imageReply.text(), /"done":true/);
    const imageParts = () => requests.at(-1)!.messages.flatMap((message) =>
      Array.isArray(message.content) ? message.content.filter((part) => part.type === 'image_url') : []
    );
    assert.deepEqual(imageParts(), [{ type: 'image_url', image_url: { url: `data:image/png;base64,${image.data}` } }]);
    const imageToolResult = await post({ chatId: 'image-chat', resume: true, attachmentChat: true, toolResponses, tools });
    assert.equal(imageToolResult.status, 200);
    assert.match(await imageToolResult.text(), /"done":true/);
    assert.equal(imageParts().length, 1, 'tool rounds keep the original image without duplicating it');
    const nextImage = await makeImage('webp');
    const replacement = await post({ chatId: 'image-chat', resume: true, message: 'Inspect only this image.', attachments: [nextImage] });
    assert.match(await replacement.text(), /"done":true/);
    assert.deepEqual(imageParts(), [{ type: 'image_url', image_url: { url: `data:image/webp;base64,${nextImage.data}` } }]);
    callToolNext = true;
    const imageFollowUp = await post({ chatId: 'image-chat', resume: true, attachmentChat: true, message: 'And the color?', tools });
    assert.match(await imageFollowUp.text(), /"done":true/);
    assert.equal(imageParts().length, 0, 'a text-only follow-up does not send earlier pixels');
    assert.ok(JSON.stringify(requests.at(-1)?.messages).includes(secret), 'text history remains available');
    const textContinuation = await post({ chatId: 'image-chat', toolResponses, tools });
    assert.match(await textContinuation.text(), /"done":true/);
    assert.equal(imageParts().length, 0, 'tool results cannot reintroduce pixels from another user message');

    const ref = { id: `att_${crypto.randomUUID()}`, name: 'original-receipt.png' };
    const metadata = { mode: 'submit', files: [ref] };
    callToolNext = true;
    const fileOnly = await post({ chatId: 'image-chat', resume: true, message: 'Submit the original.', imageSubmission: metadata, tools });
    assert.equal(fileOnly.status, 200);
    assert.match(await fileOnly.text(), /"done":true/);
    assert.equal(imageParts().length, 0, 'a metadata-only request must not replay even an earlier vision turn');
    const submitted = JSON.stringify(requests.at(-1)?.messages);
    assert.ok(submitted.includes(ref.id) && submitted.includes(ref.name));
    assert.ok(!submitted.includes(image.data) && !submitted.includes(secret));
    const fileResult = await post({ chatId: 'image-chat', toolResponses, attachmentChat: true, tools });
    assert.match(await fileResult.text(), /"done":true/);
    assert.equal(imageParts().length, 0, 'metadata-only is pinned to the entire tool loop, not just its first request');
    const visionAgain = await post({ chatId: 'image-chat', resume: true, attachmentChat: true, message: 'Read the diagram again.' });
    assert.match(await visionAgain.text(), /"done":true/);
    assert.equal(imageParts().length, 0, 'asking for the diagram does not reselect it');
    const reselected = await post({ chatId: 'image-chat', message: 'Read it again.', attachments: [image] });
    assert.match(await reselected.text(), /"done":true/);
    assert.deepEqual(imageParts(), [{ type: 'image_url', image_url: { url: `data:image/png;base64,${image.data}` } }]);
    const fresh = await post({ chatId: 'metadata-fresh', message: 'Attach this original.', imageSubmission: metadata, tools });
    assert.equal(fresh.status, 200, 'metadata alone can start a private chat');
    await fresh.text();
    const beforeRejected = requests.length;
    for (const invalidRequest of [
      { imageSubmission: metadata, attachments: [image] },
      { imageSubmission: metadata, toolResponses },
      { imageSubmission: { mode: 'submit', files: [{ ...ref, data: image.data }] } },
    ]) {
      const rejected = await post({ message: 'Submit the original.', ...invalidRequest });
      assert.equal(rejected.status, 400);
      await rejected.text();
    }
    assert.equal(requests.length, beforeRejected);

    failNext = true;
    const failedImageTurn = await post({ chatId: 'image-chat', resume: true, message: 'Try another analysis.', attachments: [image] });
    const imageFailure = await failedImageTurn.text();
    assert.match(imageFailure, /IMAGE_INPUT_FAILED/);
    assert.match(imageFailure, /model and gateway support image input/);
    assert.equal(imageFailure.includes(image.data), false);
    const missingImageHistory = await post({ chatId: 'missing-image-chat', resume: true, attachments: [image] });
    assert.equal(missingImageHistory.status, 409, 'new images must not silently replace an evicted conversation');
    await missingImageHistory.text();
    const broken = Buffer.from(image.data, 'base64');
    broken[broken.indexOf(Buffer.from('IDAT')) + 4] ^= 0xff;
    const beforeInvalid = requests.length;
    const invalidImage = await post({ attachments: [{ ...image, data: broken.toString('base64') }] });
    assert.equal(invalidImage.status, 400);
    assert.match(await invalidImage.text(), /could not be decoded/);
    assert.equal(requests.length, beforeInvalid, 'damaged image data must not reach the model');

    const oversizedText = await post({ message: 'a'.repeat(1024 * 1024) });
    assert.equal(oversizedText.status, 413, 'image support must not relax ordinary request limits');
    await oversizedText.text();

    for (const call of [
      { id: 'unknown', name: 'unavailable_fixture_tool', input: '{}' },
      { id: 'malformed', name: 'page_tool', input: '{' },
    ]) {
      toolCallsNext = [call];
      const rejected = await post({ chatId: `invalid-${call.id}`, attachments: [image], tools });
      const body = await rejected.text();
      assert.match(body, /"code":"INVALID_TOOL_CALL"/);
      assert.match(body, /did not run those invalid calls/);
      assert.doesNotMatch(body, /"functionCalls"|This chat is no longer|IMAGE_INPUT_FAILED/);
      const retried = await post({ chatId: `invalid-${call.id}`, attachments: [image], tools });
      assert.match(await retried.text(), /"done":true/);
      assert.equal(imageParts().length, 1);
      assert.equal(JSON.stringify(requests.at(-1)?.messages).includes('unavailable_fixture_tool'), false);
    }

    toolCallsNext = [
      { id: 'valid-in-batch', name: 'page_tool', input: '{"value":"synthetic"}' },
      { id: 'invalid-in-batch', name: 'unavailable_fixture_tool', input: '{}' },
    ];
    const mixedTurn = await post({ chatId: 'mixed-tools', attachments: [image], tools });
    const mixedReply = JSON.parse((await mixedTurn.text()).trim().split('\n').at(-1)!);
    assert.deepEqual(mixedReply.functionCalls, [{ id: 'valid-in-batch', name: 'page_tool', args: { value: 'synthetic' } }]);
    const validResponse = [{
      functionResponse: { id: 'valid-in-batch', name: 'page_tool', response: { result: 'Approved synthetic result.' } },
    }];
    const mixedResult = await post({ chatId: 'mixed-tools', attachmentChat: true, toolResponses: validResponse, tools });
    assert.equal(mixedResult.status, 200, 'a trailing SDK error must not hide the valid pending call');
    assert.match(await mixedResult.text(), /"done":true/);
    assert.equal(imageParts().length, 1);
    const answeredIds = requests.at(-1)!.messages
      .filter((message) => message.role === 'tool')
      .map((message) => 'tool_call_id' in message ? message.tool_call_id : undefined);
    assert.deepEqual(answeredIds.sort(), ['invalid-in-batch', 'valid-in-batch']);
    const duplicateResult = await post({ chatId: 'mixed-tools', attachmentChat: true, toolResponses: validResponse, tools });
    assert.equal(duplicateResult.status, 409);
    assert.match(await duplicateResult.text(), /This chat exists.*TOOL_STATE_MISMATCH/);

    await formToolTurn();
    const logResponse = await fetch(`${serverUrl}/logs?json=true`, { headers: { 'X-WebMCP-Auth': token } });
    assert.equal(logResponse.status, 200);
    const logText = await logResponse.text();
    assert.match(logText, /Public question/);
    assert.match(logText, /Public response/);
    for (const privateText of [secret, fileName, image.name, image.data, ref.name, ref.id, 'private-form-text-sentinel', 'Private follow-up.', 'Private failing question.']) {
      assert.equal(logText.includes(privateText), false, 'neither requests, replies nor provider errors may leak');
      assert.equal(`${stdout}\n${stderr}`.includes(privateText), false, 'console output must also be redacted');
    }
    assert.match(logText, /redacted: chat contains attachments/);
    const diagnosticLogs = JSON.parse(logText).logs;
    assert.ok(diagnosticLogs.some((entry: { reasonCode?: string; toolCallCounts?: { invalid: number; pending: number } }) =>
      entry.reasonCode === 'INVALID_TOOL_CALL' && entry.toolCallCounts?.invalid === 1 && entry.toolCallCounts.pending === 0
    ));
    assert.ok(diagnosticLogs.some((entry: { toolCallCounts?: { invalid: number; pending: number } }) =>
      entry.toolCallCounts?.invalid === 1 && entry.toolCallCounts.pending === 1
    ));

    await (await post({ chatId: 'private' }, '/api/chat/reset')).text();
    const missing = await post({ chatId: 'private', message: 'Continue', attachmentChat: true });
    assert.equal(missing.status, 409);
    assert.match(await missing.text(), /attach the files again/);
    const newChat = await post({ chatId: 'private', message: 'Start over.', tools });
    assert.match(await newChat.text(), /Public response/);
    assert.ok(requests.at(-1)?.tools?.length, 'reset restores normal page-tool chats');
    assert.equal(JSON.stringify(requests.at(-1)?.messages).includes(secret), false);

    // This fixture server is private to the test. Start its byte budget at zero.
    await (await post({}, '/api/chat/reset')).text();
    const fullImage = paddedPng(image, 1024 * 1024);
    const postImages = async (chatId: string, count: number, resume = false) => {
      const response = await post({
        chatId, resume, attachments: Array.from({ length: count }, () => fullImage),
      });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /"done":true/);
      assert.equal(imageParts().length, count);
      requests.length = 0;
    };
    await postImages('image-budget', 3);
    for (let chat = 1; chat < 21; chat++) await postImages(`image-budget-${chat}`, 3);
    await postImages('last-MiB', 1);
    await postImages('image-budget', 3, true); // Replacing this turn at exactly 64 MiB does not evict a chat.
    const textAtCapacity = await post({ chatId: 'image-budget-1', resume: true, message: 'Continue without the photos.' });
    assert.equal(textAtCapacity.status, 200, 'the next oldest chat was not evicted');
    assert.match(await textAtCapacity.text(), /"done":true/);
    assert.equal(imageParts().length, 0);
    await postImages('freed-space', 3);
    await postImages('extra-image-chat', 1);
    const evicted = await post({ chatId: 'image-budget-2', resume: true, attachments: [image] });
    assert.equal(evicted.status, 409, 'the least recently used chat is evicted above 64 MiB, even when resuming with new images');
    await evicted.text();
    await (await post({ chatId: 'image-budget' }, '/api/chat/reset')).text();
    const afterReset = await post({ chatId: 'image-budget', attachments: [image] });
    assert.equal(afterReset.status, 200);
    assert.match(await afterReset.text(), /"done":true/);
  } finally {
    child.removeAllListeners('exit');
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await close(provider);
  }
});
