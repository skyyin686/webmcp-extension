/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTokenLimit, MAX_TOOL_RESPONSE_CHARS } from '../../extension/sidepanel/services/toolResults.js';

test('applyTokenLimit leaves responses under the maximum character limit untouched', () => {
  const shortString = 'Short tool response with normal size data.';
  assert.equal(applyTokenLimit(shortString), shortString);

  const shortObject = { status: 'success', count: 42 };
  assert.deepEqual(applyTokenLimit(shortObject), shortObject);

  assert.equal(applyTokenLimit(null), null);
  assert.equal(applyTokenLimit(undefined), undefined);
});

test('applyTokenLimit leaves string and JSON payloads up to 100,000 characters untouched', () => {
  const jsonOverhead = JSON.stringify({ content: '' }).length;
  for (const length of [30001, 99999, 100000]) {
    const stringPayload = 'A'.repeat(length);
    assert.equal(applyTokenLimit(stringPayload), stringPayload);

    const objectPayload = { content: 'X'.repeat(length - jsonOverhead) };
    assert.equal(applyTokenLimit(objectPayload), objectPayload);
  }
});

test('applyTokenLimit truncates oversized string payloads and appends security warning', () => {
  const oversizedPayload = 'A'.repeat(100001);
  const result = applyTokenLimit(oversizedPayload);

  assert.ok(typeof result === 'string');
  assert.equal(result.split('\n\n')[0], oversizedPayload.slice(0, MAX_TOOL_RESPONSE_CHARS));
  assert.equal(result.split('\n\n')[0].length, 100000);
  assert.ok(result.includes('WEBMCP_SECURITY_WARNING'));
  assert.ok(result.includes('Tool response exceeded maximum allowable limit (100001 > 100000 characters)'));
});

test('applyTokenLimit truncates oversized JSON payloads and appends security warning', () => {
  const largeObject = {
    content: 'X'.repeat(100001 - JSON.stringify({ content: '' }).length),
  };
  const result = applyTokenLimit(largeObject);

  assert.ok(typeof result === 'string');
  assert.equal(result.split('\n\n')[0], JSON.stringify(largeObject).slice(0, MAX_TOOL_RESPONSE_CHARS));
  assert.equal(result.split('\n\n')[0].length, 100000);
  assert.ok(result.includes('WEBMCP_SECURITY_WARNING'));
  assert.ok(result.includes('Tool response exceeded maximum allowable limit (100001 > 100000 characters)'));
});
