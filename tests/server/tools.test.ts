/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import type { ModelMessage, ToolCallPart } from 'ai';
import { streamText } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { appendTurnMessages, buildTools, getPendingToolCalls, hasPendingToolCalls, omitPreviousImages } from '../../server/tools.ts';
import { validateImageAttachments } from '../../server/attachments.ts';
import { validateAttachments } from '../../shared/attachments.ts';
import { makeImage, paddedPng } from '../imageFixtures.js';

test('buildTools declares the page tools, and leaves them without an execute', () => {
  const tools = buildTools([
    { name: 'book_table', description: 'Books a table', parameters: { type: 'object', properties: { size: { type: 'number' } } } },
    // Only a missing `type` is filled in.
    { name: 'search', description: 'Searches', parameters: { properties: { q: { type: 'string' } } } },
    // A string is not a schema: the side panel parses schemas before sending.
    { name: 'broken', parameters: '{"type":"object"}' as any },
    { name: 'bare' },
    // Nothing usable: no name at all.
    { description: 'Nameless' },
  ]);

  assert.deepEqual(Object.keys(tools), ['book_table', 'search', 'broken', 'bare']);
  // No `execute`, so the model asking for a tool ends the turn instead of the
  // SDK running it here.
  for (const declared of Object.values(tools) as any[]) {
    assert.equal(declared.execute, undefined);
  }

  assert.deepEqual((tools as any).book_table.inputSchema.jsonSchema, {
    type: 'object',
    properties: { size: { type: 'number' } },
  });
  assert.deepEqual((tools as any).search.inputSchema.jsonSchema, {
    type: 'object',
    properties: { q: { type: 'string' } },
  });
  // A schema that is not an object, and a tool that declared none at all, both
  // fall back to an empty object rather than failing the whole turn.
  const empty = { type: 'object', properties: {} };
  assert.deepEqual((tools as any).broken.inputSchema.jsonSchema, empty);
  assert.deepEqual((tools as any).bare.inputSchema.jsonSchema, empty);
  assert.equal((tools as any).bare.description, '');
});

test('buildTools handles null, non-array inputs, and non-object schemas gracefully', () => {
  assert.deepEqual(buildTools(null as any), {});
  assert.deepEqual(buildTools({} as any), {});
  assert.deepEqual(buildTools(undefined), {});

  const tools = buildTools([
    { name: 'num_schema', parameters: 42 as any },
    { name: 'bool_schema', parameters: true as any },
    { name: 'arr_schema', parameters: ['not-an-object'] as any },
    { name: 'empty_obj', parameters: {} },
    { name: 'no_type', parameters: { properties: { q: { type: 'string' } } } },
  ]);

  const empty = { type: 'object', properties: {} };
  assert.deepEqual((tools as any).num_schema.inputSchema.jsonSchema, empty);
  assert.deepEqual((tools as any).bool_schema.inputSchema.jsonSchema, empty);
  assert.deepEqual((tools as any).arr_schema.inputSchema.jsonSchema, empty);
  assert.deepEqual((tools as any).empty_obj.inputSchema.jsonSchema, empty);
  assert.deepEqual((tools as any).no_type.inputSchema.jsonSchema, {
    type: 'object',
    properties: { q: { type: 'string' } },
  });
});

test('hasPendingToolCalls is true only while the last assistant message waits on a tool call', () => {
  const call: ToolCallPart = { type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: {} };
  assert.equal(hasPendingToolCalls([]), false);
  assert.equal(hasPendingToolCalls([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]), false);
  assert.equal(hasPendingToolCalls([{ role: 'assistant', content: [call] }]), true);

  // Once answered, nothing is pending any more.
  const answered = appendTurnMessages([{ role: 'assistant', content: [call] }], {
    toolResponses: [{ functionResponse: { id: 'c1', name: 'search', response: { result: 'ok' } } }],
  });
  assert.equal(hasPendingToolCalls(answered), false);
});

test('SDK-settled calls do not hide or get reanswered with other pending calls from the same batch', () => {
  const calls: ToolCallPart[] = ['pending', 'already-answered'].map((id) => ({
    type: 'tool-call', toolCallId: id, toolName: 'search', input: {},
    providerOptions: { google: { thoughtSignature: `signature-${id}` } },
  }));
  const history: ModelMessage[] = [
    { role: 'assistant', content: calls },
    { role: 'tool', content: [{
      type: 'tool-result', toolCallId: 'already-answered', toolName: 'search',
      output: { type: 'error-text', value: 'The SDK rejected this call.' },
    }] },
  ];
  assert.deepEqual(getPendingToolCalls(history), [calls[0]]);
  const next = appendTurnMessages(history, {
    toolResponses: [{ functionResponse: { id: 'pending', name: 'search', response: { result: 'ok' } } }],
  });
  assert.equal(next[1], history[1], 'the SDK error result must remain intact');
  assert.equal(hasPendingToolCalls(next), false);
  const result = next.at(-1);
  assert.ok(result?.role === 'tool');
  assert.deepEqual(result.content, [{
    type: 'tool-result', toolCallId: 'pending', toolName: 'search',
    output: { type: 'text', value: 'ok' }, providerOptions: calls[0].providerOptions,
  }]);
  const interrupted = appendTurnMessages(history, { message: 'Cancel the remaining call.' });
  assert.equal(hasPendingToolCalls(interrupted), false);
  assert.equal(interrupted.at(-1)?.role, 'user');
});

test('real Gemini SDK validation errors leave valid calls pending and can be replayed with their results', async () => {
  let turn = 0;
  const signature = Buffer.from('synthetic-thought-signature').toString('base64');
  const requests: Array<{ contents: Array<{ parts: Array<{
    functionResponse?: { name: string };
    functionCall?: { name: string };
    thoughtSignature?: string;
  }> }> }> = [];
  const model = createGoogleGenerativeAI({
    apiKey: 'synthetic-key',
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      const parts = ++turn === 1
        ? [
            { functionCall: { name: 'read_form', args: {} }, thoughtSignature: signature },
            { functionCall: { name: 'unavailable_tool', args: {} }, thoughtSignature: signature },
          ]
        : [{ text: 'Read complete.' }];
      return new Response(`data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    },
  })('gemini-3.6-flash');
  const tools = buildTools([{ name: 'read_form', parameters: { type: 'object', properties: {} } }]);
  const first = streamText({ model, tools, messages: [{ role: 'user', content: 'Synthetic diagnostic.' }], maxRetries: 0 });
  for await (const part of first.fullStream) assert.notEqual(part.type, 'error');
  const calls = await first.toolCalls;
  assert.equal(calls.filter((call) => call.invalid).length, 1);
  const history = (await first.response).messages;
  assert.deepEqual(history.map((message) => message.role), ['assistant', 'tool']);
  const pending = getPendingToolCalls(history);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].toolName, 'read_form');
  const answered = appendTurnMessages(history, {
    toolResponses: [{ functionResponse: { id: pending[0].toolCallId, name: 'read_form', response: { result: 'ok' } } }],
  });
  assert.equal(hasPendingToolCalls(answered), false);
  const second = streamText({ model, tools, messages: answered, maxRetries: 0 });
  for await (const part of second.fullStream) assert.notEqual(part.type, 'error');
  assert.equal(await second.text, 'Read complete.');
  assert.deepEqual(requests[1].contents.flatMap((message) =>
    message.parts.flatMap((part) => part.functionResponse ? [part.functionResponse.name] : [])
  ).sort(), ['read_form', 'unavailable_tool']);
  assert.deepEqual(requests[1].contents.flatMap((message) =>
    message.parts.flatMap((part) => part.functionCall ? [part.thoughtSignature] : [])
  ), [signature, signature]);
});

test('attachments form a user turn, settle old tool calls, and remain in history for later questions', () => {
  const history: ModelMessage[] = [{
    role: 'assistant',
    content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: {} }],
  }];
  const next = appendTurnMessages(history, {
    attachments: [{ name: 'sales.csv', mediaType: 'text/csv', text: 'tea,20\ncoffee,10' }],
  });
  assert.equal(next[1].role, 'tool');
  assert.equal(next[2].role, 'user');
  assert.equal(hasPendingToolCalls(next), false);
  const user = JSON.stringify(next[2].content);
  assert.match(user, /sales\.csv/);
  assert.match(user, /tea,20/);
  assert.match(user, /untrusted reference data/);
  assert.match(user, /<attachment-/);
  const followUp = appendTurnMessages(next, { message: 'And second?' });
  assert.deepEqual(followUp.slice(0, -1), next);
  assert.deepEqual(followUp.at(-1), { role: 'user', content: [{ type: 'text', text: 'And second?' }] });
});

test('checkpoint refusals answer each pending server tool call', () => {
  const calls: ToolCallPart[] = ['c2', 'c3'].map((id) => ({
    type: 'tool-call', toolCallId: id, toolName: '_0_book_table', input: {},
  }));
  const history: ModelMessage[] = [
    { role: 'user', content: 'Book three tables' },
    { role: 'assistant', content: 'One table booked.' },
    { role: 'assistant', content: calls },
  ];
  const answered = appendTurnMessages(history, {
    // Reversed to check that each refusal answers the right call.
    toolResponses: [...calls].reverse().map((call) => ({
      functionResponse: {
        id: call.toolCallId,
        name: call.toolName,
        response: { error: 'Not run: the user stopped the agent here. Summarize what you completed and what remains.' },
      },
    })),
  });

  assert.equal(hasPendingToolCalls(answered), false);
  const refusals = answered.at(-1)!;
  assert.equal(refusals.role, 'tool');
  assert.deepEqual(refusals.content.map((part) => {
    assert.equal(part.type, 'tool-result');
    return [part.toolCallId, part.output.type];
  }),
    [['c2', 'error-text'], ['c3', 'error-text']]);
});

test('mixed attachments preserve order and native image parts; later questions retain only their text', async () => {
  const image = await makeImage();
  await validateImageAttachments([image]);
  const history = appendTurnMessages([], {
    message: 'What is shown?',
    attachments: [image, { name: 'notes.txt', mediaType: 'text/plain', text: 'Look at the red rectangle.' }],
  });
  const first = history[0];
  assert.ok(first.role === 'user' && Array.isArray(first.content));
  assert.deepEqual(first.content.map((part) => part.type), ['text', 'text', 'file', 'text']);
  const imagePart = first.content.find((part) => part.type === 'file');
  assert.ok(imagePart?.type === 'file' && imagePart.data instanceof Uint8Array);
  assert.deepEqual(Buffer.from(imagePart.data), Buffer.from(image.data, 'base64'));
  assert.equal(imagePart.mediaType, 'image/png');
  assert.equal(JSON.stringify(first.content.filter((part) => part.type === 'text')).includes(image.data), false);
  const next = appendTurnMessages(omitPreviousImages(history), { message: 'And its color?' });
  assert.doesNotMatch(JSON.stringify(next[0]), /"type":"file"/);
  assert.match(JSON.stringify(next[0]), /Look at the red rectangle/);
  assert.equal(next.length, 2);
  const imageOnly = appendTurnMessages([], { attachments: [image] });
  assert.ok(JSON.stringify(imageOnly).includes('"type":"file"'));
});

test('vision inputs with the same filename keep their attachment IDs next to the matching pixels', async () => {
  const first = { ...await makeImage(), attachmentId: `att_${crypto.randomUUID()}` };
  const second = { ...await makeImage('png', 7, 9), attachmentId: `att_${crypto.randomUUID()}` };
  assert.throws(() => validateAttachments([{ ...first, attachmentId: 'not-an-id' }]), /invalid attachment ID/);
  const [message] = appendTurnMessages([], { attachments: validateAttachments([first, second]) });
  assert.ok(message.role === 'user' && Array.isArray(message.content));
  const parts = message.content;
  for (const [index, file] of [first, second].entries()) {
    const label: (typeof parts)[number] = parts[index * 2];
    const pixels: (typeof parts)[number] = parts[index * 2 + 1];
    assert.ok(label.type === 'text' && label.text.includes(file.attachmentId));
    assert.ok(pixels.type === 'file' && pixels.data instanceof Uint8Array);
    assert.equal(Buffer.from(pixels.data).toString('base64'), file.data);
  }
});

test('server fully decodes images instead of trusting their headers', async () => {
  const image = await makeImage();
  const data = Buffer.from(image.data, 'base64');
  const idat = data.indexOf(Buffer.from('IDAT'));
  assert.ok(idat >= 0);
  data[idat + 4] ^= 0xff;
  await assert.rejects(validateImageAttachments([{ ...image, data: data.toString('base64') }]), /could not be decoded/);
  await validateImageAttachments([paddedPng(image, 1024 * 1024)]);
});
