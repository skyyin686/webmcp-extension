/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type OutputUnit, Validator } from '@cfworker/json-schema';
import { isToolUntrusted } from './toolEncoder.js';
import { UserFacingError, type WebMCPTool } from '../types/index.js';
import { incompleteForm, readFormPayload } from './survey123ImageAdapter.js';
import { AttachmentValidationError, inspectModelImage } from '../../../shared/attachments.ts';
import type { FormToolImage } from '../../../shared/formToolImages.ts';

/**
 * What happens to a tool's result on its way back to the model: it is cut to
 * a size the context can take, and spotlighted when the page marked the tool
 * as returning untrusted content. Kept apart from the agent loop so each rule
 * can be read and tested on its own.
 */

/** Tool results longer than this are cut, so a page cannot flood the model's context. */
export const MAX_TOOL_RESPONSE_CHARS = 100000;

export class FormReadError extends UserFacingError {}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Only authored image slots are traversed. The pointer also identifies the enclosing repeat instance, even for identical paths. */
export function splitFormIllustrations(raw: unknown, verified: boolean, schema?: WebMCPTool['outputSchema'], expectedSession?: string):
  { formSessionId: string; text: string; images: FormToolImage[] } | undefined {
  const fail = (reason: string): never => { throw new FormReadError(`${reason} No form illustration batch was delivered.`); };
  let parsed: ReturnType<typeof readFormPayload>;
  try { parsed = readFormPayload(raw, verified ? schema : undefined); }
  catch (error) { return fail(error instanceof UserFacingError ? error.message : 'Invalid or excessively nested read_form receipt.'); }
  if (!parsed || parsed.isError) {
    if (verified || (typeof raw === 'string' ? raw.includes('images') : object(raw) && JSON.stringify(raw).includes('"images"'))) {
      return fail('read_form failed or returned an invalid form receipt.');
    }
    return undefined;
  }
  const { body } = parsed;
  if (typeof body.formSessionId !== 'string' || !body.formSessionId.trim() || !Array.isArray(body.questions)) {
    if (verified || JSON.stringify(body).includes('"images"')) return fail('read_form did not return a current form and question tree.');
    return undefined;
  }
  if (expectedSession !== undefined && body.formSessionId !== expectedSession) {
    return fail('The form session changed. The original form was not rechecked.');
  }
  if (incompleteForm(body)) return fail('The page reported an incomplete read_form result.');
  const images: FormToolImage[] = [];
  const slots = new Set<unknown>();
  let altOnly = 0, visited = 0;
  function budget(depth: number) {
    if (++visited > 10000 || depth > 64) fail('The form exceeds the supported tree size or depth.');
  }
  function take(node: Record<string, unknown>, location: string) {
    if (!('images' in node)) return;
    if (!Array.isArray(node.images)) return fail(`Invalid image list at ${location}.`);
    const entries = node.images.map((item: unknown, index: number) => {
      budget(0);
      const ref = `${location}/images/${index}`;
      if (!object(item) || !(item.alt === null || typeof item.alt === 'string')) return fail(`Invalid illustration at ${ref}.`);
      if ('error' in item) return fail(`The page could not read the illustration at ${ref}.`);
      if (Object.keys(item).length === 1) { altOnly++; return { alt: item.alt }; }
      if (!verified) return fail('This document is not authorized to share Survey123 illustrations.');
      if (item.mediaType !== 'image/png' || typeof item.data !== 'string') return fail(`Invalid PNG data at ${ref}.`);
      try { inspectModelImage(item.data, item.mediaType); } catch (e) {
        if (!(e instanceof AttachmentValidationError)) throw e;
        return fail(`${ref}: ${e.message}`);
      }
      images.push({ ref, mediaType: item.mediaType, data: item.data });
      // Preserve the page path, labels and repeat instance metadata in the tree, never the bytes or source URL.
      return { alt: item.alt, imagePart: images.length };
    });
    slots.add(entries);
    node.images = entries;
  }
  function visit(nodes: unknown[], pointer: string, depth: number) {
    nodes.forEach((node, i) => {
      budget(depth);
      if (!object(node)) { if (verified) fail('Invalid node in the form tree.'); return; }
      const at = `${pointer}/${i}`;
      if (node.kind === 'question' || node.kind === 'note' || node.kind === 'page' || node.kind === 'group' || node.kind === 'repeat') {
        if ((node.kind === 'question' || node.kind === 'note') && Array.isArray(node.images) && node.images.length &&
          (typeof node.path !== 'string' || !node.path.startsWith('/'))) return fail(`Missing form path at ${at}.`);
        take(node, at);
      } else if (node.images !== undefined) return fail(`Unknown illustration owner at ${at}.`);
      if (node.kind === 'page' || node.kind === 'group') {
        if (!Array.isArray(node.questions)) return fail(`Missing question list at ${at}.`);
        visit(node.questions, `${at}/questions`, depth + 1);
      } else if (node.kind === 'repeat') {
        if (!Array.isArray(node.instances)) return fail(`Missing repeat instances at ${at}.`);
        node.instances.forEach((instance: unknown, index: number) => {
          budget(depth);
          if (!object(instance) || !Array.isArray(instance.questions)) return fail(`Invalid repeat instance at ${at}/instances/${index}.`);
          visit(instance.questions, `${at}/instances/${index}/questions`, depth + 1);
        });
      }
    });
  }
  if (object(body.surveyInfo)) for (const region of ['header', 'description']) {
    const node = body.surveyInfo[region];
    if (object(node)) take(node, `/surveyInfo/${region}`);
  }
  visit(body.questions, '/questions', 0);
  let removedPrivateData = false;
  const text = JSON.stringify(body, (key, value: unknown) => {
    if (/^(?:data|src|url|href|answer|answers|currentValue|attachments|files)$/i.test(key) ||
        (key === 'images' && !slots.has(value))) {
      removedPrivateData = true;
      return undefined;
    }
    if (typeof value === 'string' && /\/\/|data:image\/|\?/i.test(value)) return value.replace(/\S+/g, word => {
      if (!/\/\/|data:image\//i.test(word) && !(word.includes('?') && word.includes('='))) return word;
      removedPrivateData = true;
      return '[address omitted]';
    });
    return value;
  });
  if (!verified) {
    if (removedPrivateData) return fail('Unverified form data cannot be shared as a text fallback.');
    return undefined;
  }
  // Leave direct legacy receipts to the existing text/JSON pipeline. Never forward an envelope's unused alternate content.
  if (!images.length && !removedPrivateData && !parsed.wrapped && expectedSession === undefined) return undefined;
  const notice = images.length && altOnly ? `\n${altOnly} illustration(s) have only alt metadata; no pixels are available for those entries.` : '';
  if ((images.length || expectedSession !== undefined) && text.length + notice.length > MAX_TOOL_RESPONSE_CHARS) {
    return fail('The form text exceeds 100,000 characters after removing image data.');
  }
  return { formSessionId: body.formSessionId, text: text + notice, images };
}

export function applyTokenLimit(result: unknown): unknown {
  if (result === undefined || result === null) return result;
  const str = typeof result === 'string' ? result : JSON.stringify(result);
  if (str && str.length > MAX_TOOL_RESPONSE_CHARS) {
    console.warn(
      `[WebMCP Security] Tool payload exceeded limit: ${str.length} chars (max: ${MAX_TOOL_RESPONSE_CHARS})`
    );
    const truncated = str.slice(0, MAX_TOOL_RESPONSE_CHARS);
    return `${truncated}\n\n[WEBMCP_SECURITY_WARNING: Tool response exceeded maximum allowable limit (${str.length} > ${MAX_TOOL_RESPONSE_CHARS} characters) and was truncated to protect against context exhaustion and prompt injection.]`;
  }
  return result;
}

/** At most this many schema violations are reported back to the model. */
const MAX_REPORTED_VIOLATIONS = 3;

/**
 * Checks a tool's result against the `outputSchema` the page declared for it.
 *
 * The schema is not sent to the model: only Gemini has a field for it, and
 * telling the model what a result should look like matters less than knowing
 * that the result it got really does. So the check happens here, before the
 * result is cut or spotlighted, for every backend alike.
 *
 * WebMCP hands results over JSON-serialized, so a string is parsed first, and
 * only checked as a string when it is not JSON (such as the JSON-LD text of a
 * cross-document form, when it is malformed).
 *
 * `@cfworker/json-schema` is used because it never evaluates code, which the
 * extension's content security policy would not allow.
 *
 * @returns Why the result does not match, or null when it does, when the tool
 *   declares no schema, or when the schema itself cannot be used.
 */
export function checkOutputSchema(result: unknown, tool?: WebMCPTool): string | null {
  const schema = tool?.outputSchema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return null;

  let instance = result;
  if (typeof result === 'string') {
    try {
      instance = JSON.parse(result);
    } catch {}
  }

  let errors: OutputUnit[];
  try {
    ({ errors } = new Validator(schema, '2020-12').validate(instance));
  } catch (err: unknown) {
    // A schema the validator cannot work with, such as one with a `$ref` to
    // nowhere, is the page's mistake, and does not cost the model the result.
    console.warn(`[WebMCP] Output schema of tool "${tool?.name}" could not be used:`, err);
    return null;
  }
  if (errors.length === 0) return null;

  const violations = errors
    .slice(0, MAX_REPORTED_VIOLATIONS)
    .map(({ instanceLocation, error }) => `${instanceLocation}: ${error}`);
  if (errors.length > MAX_REPORTED_VIOLATIONS) violations.push('…');
  return `The tool result does not match the tool's output schema. ${violations.join(' ')}`;
}

/**
 * Base64-encodes a UTF-8 string in the browser.
 *
 * `btoa` only accepts Latin-1, and the old `unescape(encodeURIComponent(...))`
 * trick throws a URIError on a lone surrogate — which `applyTokenLimit` can
 * produce when it truncates mid-character. `TextEncoder` replaces unpaired
 * surrogates with U+FFFD instead of throwing, so this cannot fail on any input.
 */
function encodeBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  // Chunked to stay well under the argument-count limit of String.fromCharCode.
  const CHUNK_SIZE = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE));
  }
  return btoa(binary);
}

/**
 * Spotlights the result of a tool marked `untrustedContentHint: true`, and
 * returns any other result as it is.
 *
 * Encoding is the stronger spotlighting, but it takes a model that decodes
 * base64 reliably. Callers that pass a fence get delimiting instead, with any
 * forged closing marker stripped so the data cannot break out.
 */
export function applySpotlighting(result: unknown, tool?: WebMCPTool, fence?: string): unknown {
  if (!isToolUntrusted(tool)) return result;

  const rawStr = typeof result === 'string' ? result : JSON.stringify(result);

  if (fence) {
    const fenced = (rawStr || '').split(`</${fence}>`).join('');
    return `<${fence}>\n${fenced}\n</${fence}>`;
  }

  return encodeBase64(rawStr || '');
}

/**
 * Refreshes the page's tools after a round of tool calls, and waits until they
 * have settled, so the next request declares the tools the page has now.
 *
 * A call can change them, by navigating, or by rendering a view with tools of
 * its own, and a page can take a while to register those: the content script
 * only reports the list once its changes have paused. So this waits for a
 * report, then for `quietMs` without another, and gives up after `timeoutMs`,
 * keeping whatever tools arrived by then.
 */
export async function waitForToolsToSettle(
  toolsRef: { readonly current: WebMCPTool[] },
  {
    requestTools,
    signal,
    quietMs = 250,
    timeoutMs = 2000,
    pollMs = 25,
  }: {
    requestTools: () => Promise<void>;
    signal?: AbortSignal;
    quietMs?: number;
    timeoutMs?: number;
    pollMs?: number;
  }
): Promise<void> {
  const start = performance.now();
  // Every report replaces the array, even when the tools are the same.
  let seen = toolsRef.current;
  let lastReport: number | null = null;

  try {
    await requestTools();
  } catch {}

  while (!signal?.aborted && performance.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    if (toolsRef.current !== seen) {
      seen = toolsRef.current;
      lastReport = performance.now();
    }
    if (lastReport !== null && performance.now() - lastReport >= quietMs) return;
  }
}
