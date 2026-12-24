/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Validator } from '@cfworker/json-schema';
import { MAX_ATTACHMENTS, type ImageReference } from '../../../shared/attachments.ts';
import { UserFacingError, type AttachmentSummary } from '../types/index.js';
import { blobBase64 } from './attachments.js';

const MARKER = 'x-webmcp-attachment';
type Schema = Record<string, unknown>;
type Field = { path: string[]; multiple: boolean };
type Binding = { path: string[]; image: AttachmentSummary; source: NonNullable<AttachmentSummary['localImage']>; index?: number };
const isRecord = (value: unknown): value is Schema => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Only named properties explicitly marked by the site can receive bytes. Never infer this from a field name. */
export function imageToolContract(schema: Schema, references: readonly ImageReference[]) {
  const fields: Field[] = [];
  function project(node: Schema, path: string[]): Schema | undefined {
    const array = node.type === 'array';
    const markedItem = array && isRecord(node.items) && node.items[MARKER] === 'image';
    if (node[MARKER] === 'image' || markedItem) {
      if (!path.length || (!array && node.type !== 'object') ||
          (array && (!isRecord(node.items) || node.items.type !== 'object'))) return undefined;
      fields.push({ path, multiple: array });
      if (!references.length) return undefined;
      const maxItems = Math.min(references.length, MAX_ATTACHMENTS, typeof node.maxItems === 'number' ? node.maxItems : MAX_ATTACHMENTS);
      const minItems = Math.max(1, typeof node.minItems === 'number' ? node.minItems : 1);
      if (array && maxItems < minItems) return undefined;
      const ref = { type: 'string', enum: references.map((file) => file.id), description: 'Use a selected original image ID, never file contents.' };
      return array ? {
        type: 'array', items: ref, uniqueItems: true, maxItems, minItems,
        ...(typeof node.description === 'string' && { description: node.description }),
      } : { ...ref, ...(typeof node.description === 'string' && { description: `${node.description} ${ref.description}` }) };
    }
    if (!isRecord(node.properties)) return node;
    const properties: Array<[string, unknown]> = [];
    let changed = false;
    for (const [name, child] of Object.entries(node.properties)) {
      const next = isRecord(child) ? project(child, [...path, name]) : child;
      if (next === undefined && Array.isArray(node.required) && node.required.includes(name)) return undefined;
      if (next !== undefined) properties.push([name, next]);
      changed ||= next !== child;
    }
    return changed ? { ...node, properties: Object.fromEntries(properties) } : node;
  }
  const parameters = project(schema, []);
  return { parameters, fields };
}

function parentOf(args: Schema, path: readonly string[]): Schema | undefined {
  let record = args;
  for (const key of path.slice(0, -1)) {
    const next = Object.hasOwn(record, key) ? record[key] : undefined;
    if (!isRecord(next)) return undefined;
    record = next;
  }
  return record;
}

function setImageArgument(payload: Schema, { path, index }: Binding, file: { name: string; mediaType: string; data: string }): void {
  const parent = parentOf(payload, path);
  if (!parent) throw new UserFacingError('The receiving image field is no longer available.');
  const key = path[path.length - 1];
  if (index === undefined) parent[key] = file;
  else {
    const array = parent[key];
    if (!Array.isArray(array)) throw new UserFacingError('The receiving field is not an image array.');
    array[index] = file;
  }
}

export function bindOriginalImages(
  fields: readonly Field[], args: Schema, selected: readonly AttachmentSummary[], unavailable: ReadonlySet<string>,
): Binding[] {
  const bindings: Binding[] = [];
  const used = new Set<string>();
  for (const { path, multiple } of fields) {
    const parent = parentOf(args, path);
    const key = path[path.length - 1];
    if (!parent || !Object.hasOwn(parent, key)) continue;
    const value = parent[key];
    const ids = multiple ? value : [value];
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_ATTACHMENTS) {
      throw new UserFacingError(`The image field requires 1 to ${MAX_ATTACHMENTS} selected attachment IDs.`);
    }
    let previousIndex = -1;
    for (const [index, id] of ids.entries()) {
      const position = selected.findIndex((file) => file.id === id);
      const image = selected[position];
      if (!image?.localImage || used.has(id) || unavailable.has(id) || position <= previousIndex || used.size >= MAX_ATTACHMENTS) {
        throw new UserFacingError('Use only the available original images selected for this request, once each and in the selected order.');
      }
      used.add(id);
      previousIndex = position;
      bindings.push({ path, image, source: image.localImage, ...(multiple && { index }) });
    }
  }
  if (used.size && used.size !== selected.length) {
    throw new UserFacingError('The tool call did not include all selected originals. No file was sent.');
  }
  return bindings;
}

/** Do not create a Base64 copy until permission has been obtained. Never put the result in chat history. */
export async function materializeOriginalImages(args: Schema, bindings: readonly Binding[], schema: Schema, signal: AbortSignal): Promise<Schema> {
  const payload = structuredClone(args);
  for (const binding of bindings) {
    signal.throwIfAborted();
    let data: string;
    try {
      data = await blobBase64(binding.source.original);
    } catch {
      throw new UserFacingError('The original image could not be read. Attach it again.');
    }
    signal.throwIfAborted();
    setImageArgument(payload, binding, { name: binding.image.name, mediaType: binding.source.mediaType, data });
  }
  let valid: boolean;
  try {
    valid = new Validator(schema, '2020-12').validate(payload).valid;
  } catch {
    throw new UserFacingError('The website image tool schema could not be validated. No file was sent.');
  }
  if (!valid) throw new UserFacingError('The original image parameters do not match the website tool schema. No file was sent.');
  return payload;
}

export function describeImageArguments(args: Schema, bindings: readonly Binding[]): string {
  const description = structuredClone(args);
  for (const binding of bindings) {
    setImageArgument(description, binding, {
      name: binding.image.name, mediaType: binding.source.mediaType, data: '[Original file bytes, Base64 not displayed]',
    });
  }
  return JSON.stringify(description, null, 2);
}

export function consentOriginals(bindings: readonly Binding[]) {
  return bindings.map(({ path, image, source, index }) => ({
    field: `/${[...path, ...(index === undefined ? [] : [String(index)])].map((key) => key.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`,
    name: image.name, size: source.original.size, previewUrl: image.preview?.url,
  }));
}
