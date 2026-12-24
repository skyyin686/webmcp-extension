/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Validator } from '@cfworker/json-schema';
import { inspectImage, validateAttachmentFile } from '../../../shared/attachments.ts';
import { isSurveyDeployment, type SurveyDeployment } from '../../../shared/survey123Deployments.ts';
import {
  UserFacingError, type AttachmentSummary, type AttachmentToolConsent, type SurveyPhotoQuestion,
  type ToolDeclaration, type WebMCPTool,
} from '../types/index.js';
import { bytesBase64 } from './attachments.js';
import { executeTabTool, getToolExecutionTarget, type ToolExecutionTarget } from './extensionBridge.js';
import { needsToolPermission } from './toolPermissions.js';

type Schema = Record<string, unknown>;
const record = (value: unknown): value is Schema => !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: readonly string[]) =>
  Array.isArray(value) && value.length === keys.length && keys.every((key) => value.includes(key));
const mediaTypes = ['image/png', 'image/jpeg', 'image/webp'];
const imageKeys = ['kind', 'name', 'mediaType', 'width', 'height', 'data'];
const MAX_BYTES = 1024 * 1024;
const MAX_EDGE = 2048;

type SurveyWriter = WebMCPTool & { inputSchema: Schema };

/** Match a quoted destination only after the user selects original-file submission. */
export function namedPhotoQuestion(prompt: string): string | undefined {
  const text = prompt.trim().replace(/[，,]\s*(?:也)?(?:不要|不用|不)(?:覆盖(?:已有|旧)?照片|提交(?:整份)?调查)[。.!！]?$/u, '')
    .replace(/[，,]\s*(?:不要|不用|不)覆盖(?:已有|旧)?照片$/u, '');
  const match = /^(?:请\s*)?(?:把|将)\s*(?:这张|选中的|当前的|该)?\s*(?:图片|照片|截图|原图|file)\s*(?:本身)?\s*(?:填写到|填入|填到|放入|添加到|上传到)\s*([“「‘"'])([^“”「」‘’"'\r\n]{1,256})([”」’"'])\s*(?:这一|这道|该|这个)?(?:题目|问题|题|字段)?(?:中|里|内)?[。.!！]?$/iu.exec(text) ??
    /^(?:please\s+)?(?:put|place|attach|upload)\s+(?:this|the|my)\s+(?:original\s+)?(?:photo|image|file)\s+(?:in|into|to)\s+(?:the\s+)?(["'])([^"'\r\n]{1,256})(["'])\s+(?:field|question)[.!]?$/iu.exec(text);
  if (!match) return undefined;
  const closing: Record<string, string> = { '“': '”', '「': '」', '‘': '’', '"': '"', "'": "'" };
  return closing[match[1]] === match[3] ? match[2].trim() || undefined : undefined;
}

function imageWriter(tool: WebMCPTool): tool is SurveyWriter {
  const root = tool.inputSchema;
  if (tool.name !== 'apply_answers' || root?.type !== 'object' || !exact(root.required, ['formSessionId', 'answers']) ||
      !record(root.properties)) return false;
  const { formSessionId, answers } = root.properties;
  if (!record(formSessionId) || formSessionId.type !== 'string' || !record(answers) || answers.type !== 'array') return false;
  const item = answers.items;
  if (!record(item) || item.type !== 'object' || !exact(item.required, ['path', 'value']) || !record(item.properties)) return false;
  const { path, value } = item.properties;
  if (!record(path) || path.type !== 'string' || !record(value) || !Array.isArray(value.oneOf)) return false;
  const branches = value.oneOf.filter((branch: unknown): branch is Schema =>
    record(branch) && record(branch.properties) && record(branch.properties.kind) &&
    (branch.properties.kind.const === 'image' || exact(branch.properties.kind.enum, ['image'])));
  if (branches.length !== 1) return false;
  const branch = branches[0];
  if (branch.type !== 'object' || !exact(branch.required, imageKeys) || !record(branch.properties)) return false;
  const { name, mediaType, width, height, data } = branch.properties;
  return record(name) && name.type === 'string' && record(mediaType) && exact(mediaType.enum, mediaTypes) &&
    record(width) && width.type === 'integer' && record(height) && height.type === 'integer' && record(data) && data.type === 'string';
}

interface Pair { reader: WebMCPTool; writer: SurveyWriter; frameId: number }
export function surveyToolPairs(tools: readonly WebMCPTool[]): Pair[] {
  const pairs: Pair[] = [];
  for (const writer of tools) {
    const frameId = writer.frameId;
    if (frameId == null || !Number.isSafeInteger(frameId) || frameId < 0 || !imageWriter(writer)) continue;
    const readers = tools.filter((tool) => tool.frameId === frameId && tool.name === 'read_form');
    if (readers.length !== 1) continue;
    const reader = readers[0];
    if (reader.readOnlyHint !== true || reader.consequentialHint === true) continue;
    const schema = reader.inputSchema ?? {};
    if ((schema.type !== undefined && schema.type !== 'object') ||
        (schema.properties !== undefined && (!record(schema.properties) || Object.keys(schema.properties).length > 0)) ||
        !valid(schema, {})) continue;
    pairs.push({ reader, writer, frameId });
  }
  return pairs;
}

function valid(schema: Schema, value: unknown): boolean {
  try { return new Validator(schema, '2020-12').validate(value).valid; }
  catch { return false; } // Unknown schemas never authorize a lookup, write or success receipt.
}

function decodeResult(raw: unknown): unknown {
  let value = raw;
  for (let depth = 0; depth < 2 && typeof value === 'string'; depth++) {
    if (value.length > 2 * 1024 * 1024) return undefined;
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  return value;
}

function payload(raw: unknown, schema?: Schema): { body: Schema; isError: boolean } | undefined {
  const envelope = decodeResult(raw);
  if (!record(envelope)) return undefined;
  let body: unknown = envelope;
  if ('structuredContent' in envelope) body = envelope.structuredContent;
  else if (Array.isArray(envelope.content)) {
    const [part] = envelope.content;
    if (envelope.content.length !== 1 || !record(part) || part.type !== 'text') return undefined;
    body = decodeResult(part.text);
  }
  return record(body) && (!schema || valid(schema, body)) ? { body, isError: envelope.isError === true || body.isError === true } : undefined;
}

interface FormSnapshot { formSessionId: string; questions: SurveyPhotoQuestion[] }
export function readSurveySnapshot(raw: unknown, schema?: Schema): FormSnapshot {
  const parsed = payload(raw, schema);
  const body = parsed?.body;
  if (!body || parsed.isError || typeof body.formSessionId !== 'string' || !body.formSessionId.trim() || !Array.isArray(body.questions)) {
    throw new UserFacingError('The page did not provide a valid current form session and question tree. No image was sent.');
  }
  if (body.writeUnavailableReason) throw new UserFacingError('The current survey cannot be edited. No image was sent.');
  const questions: SurveyPhotoQuestion[] = [];
  const seen = new Set<string>();
  const nodes: unknown[] = [...body.questions].reverse();
  let visited = 0;
  while (nodes.length) {
    if (++visited > 10000) throw new UserFacingError('The form snapshot is too large to verify. No image was sent.');
    const node = nodes.pop();
    if (!record(node) || node.repeat != null || node.repeatInstanceId != null) continue;
    if (node.kind === 'page' || node.kind === 'group') {
      if (Array.isArray(node.questions)) for (let i = node.questions.length - 1; i >= 0; i--) nodes.push(node.questions[i]);
      continue;
    }
    // The page grants canFill for ordinary browse-enabled images. It is not an emptiness test.
    if (node.kind !== 'question' || node.type !== 'esriQuestionTypeImage' || node.canFill !== true ||
        node.readOnly !== false || node.enabled !== true || typeof node.path !== 'string' || !/^\/[^\s\x00-\x1f]+$/u.test(node.path) ||
        typeof node.label !== 'string' || !node.label.trim()) continue;
    if (seen.has(node.path)) throw new UserFacingError('The form returned duplicate image question paths. No image was sent.');
    seen.add(node.path);
    questions.push({ path: node.path, label: node.label.trim() });
  }
  return { formSessionId: body.formSessionId, questions };
}

interface PinnedForm extends Pair { tabId: number; target: ToolExecutionTarget; top: ToolExecutionTarget }
export interface SurveyPhotoPlan extends PinnedForm, SurveyPhotoQuestion {
  formSessionId: string;
  file: AttachmentSummary & { localImage: NonNullable<AttachmentSummary['localImage']> };
}
const changed = () => new UserFacingError('The form, target document or photo question changed. No image was sent. Start the request again.');
const same = (a: ToolExecutionTarget, b: ToolExecutionTarget) =>
  a.origin === b.origin && a.pathname === b.pathname && a.documentId === b.documentId;

async function surveyTarget(tabId: number, frameId: number): Promise<ToolExecutionTarget> {
  try { return await getToolExecutionTarget(tabId, frameId); }
  catch { throw new UserFacingError('Could not verify the target survey document. No image was sent.'); }
}

export async function verifySurveyDocument(form: PinnedForm, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const top = await surveyTarget(form.tabId, 0);
  const target = form.frameId === 0 ? top : await surveyTarget(form.tabId, form.frameId);
  signal.throwIfAborted();
  if (!same(top, form.top) || !same(target, form.target)) throw changed();
}

function pinnedOptions(form: PinnedForm, tool: WebMCPTool, lookup = false) {
  return {
    documentId: form.target.documentId,
    privateContent: true,
    originalImageTool: {
      schema: tool.inputSchema ?? {}, origin: form.target.origin, pinnedPath: form.target.pathname,
      consequential: tool.consequentialHint === true, requireReadOnly: lookup,
    },
  };
}

async function snapshot(form: PinnedForm, signal: AbortSignal): Promise<FormSnapshot> {
  await verifySurveyDocument(form, signal);
  signal.throwIfAborted();
  const tool = form.reader;
  if (needsToolPermission({ origin: form.target.origin, verifiedOrigin: form.target.origin, toolName: tool.name,
    tabId: form.tabId, toolFrameId: form.frameId, attachmentChat: true, readOnlyHint: tool.readOnlyHint,
    consequentialHint: tool.consequentialHint, sensitiveActionAlerts: true, inputArgs: {} })) {
    throw new UserFacingError('The form lookup is not an empty, read-only call. No image was sent.');
  }
  let raw: unknown;
  try { raw = await executeTabTool(tool.name, {}, form.frameId, form.tabId, pinnedOptions(form, tool, true)); }
  catch { throw new UserFacingError('Could not read this form from its verified document. No image was sent.'); }
  signal.throwIfAborted();
  return readSurveySnapshot(raw, tool.outputSchema);
}

export async function prepareSurveyPhoto(
  pairs: readonly Pair[], deployments: readonly SurveyDeployment[], tabId: number,
  files: readonly AttachmentSummary[], requested: string | undefined, signal: AbortSignal,
  choose: (origin: string, questions: SurveyPhotoQuestion[]) => Promise<string | null>,
): Promise<SurveyPhotoPlan | undefined> {
  const top = await surveyTarget(tabId, 0);
  const permitted: PinnedForm[] = [];
  if (isSurveyDeployment(deployments, top)) {
    for (const pair of pairs) {
      const target = pair.frameId === 0 ? top : await surveyTarget(tabId, pair.frameId);
      if (isSurveyDeployment(deployments, target)) permitted.push({ ...structuredClone(pair), tabId, top, target });
    }
  }
  signal.throwIfAborted();
  if (!permitted.length) return undefined;
  if (permitted.length !== 1) throw new UserFacingError('Several forms offer photo filling. Open the target form in its own tab.');
  const [form] = permitted;
  const [file] = files;
  if (files.length !== 1 || !file.localImage) throw new UserFacingError('Select one retained original photo for one survey question.');
  const source = file.localImage;
  if (!source.original.size || source.original.size > MAX_BYTES ||
      ![source.width, source.height].every((edge) => Number.isSafeInteger(edge) && edge > 0 && edge <= MAX_EDGE)) {
    throw new UserFacingError('Survey123 accepts originals up to 1 MiB and 2048 pixels per edge. No preview was substituted or sent.');
  }
  const observed = await snapshot(form, signal);
  const matches = observed.questions.filter((q) => !requested || q.path === requested || q.label === requested);
  if (!matches.length) throw new UserFacingError('No matching writable, non-repeat Image question was found. No image was sent.');
  const path = requested && matches.length === 1 ? matches[0].path : await choose(form.target.origin, matches);
  signal.throwIfAborted();
  const question = matches.find((q) => q.path === path);
  if (!question) throw new UserFacingError('No survey question was selected. No image was sent.');
  return { ...form, ...question, formSessionId: observed.formSessionId, file: { ...file, localImage: { ...source } } };
}

export function surveyPhotoTool(plan: SurveyPhotoPlan): ToolDeclaration {
  return {
    name: `_${plan.frameId}_${plan.writer.name}`,
    description: 'Fill the selected photo question with the selected original. This does not submit the survey.',
    parameters: { type: 'object', properties: { attachmentId: { type: 'string', enum: [plan.file.id] } },
      required: ['attachmentId'], additionalProperties: false },
  };
}

function pageArguments(plan: SurveyPhotoPlan, data: string) {
  const { name, localImage: { mediaType, width, height } } = plan.file;
  return { formSessionId: plan.formSessionId, answers: [{ path: plan.path, value: { kind: 'image', name, mediaType, width, height, data } }] };
}

export function surveyPhotoConsent(plan: SurveyPhotoPlan): AttachmentToolConsent {
  return {
    origin: plan.target.origin,
    argumentsJson: JSON.stringify(pageArguments(plan, '[Original file bytes, Base64 not displayed]'), null, 2),
    originals: [{ field: `${plan.label} (${plan.path})`, name: plan.file.name, size: plan.file.localImage.original.size,
      previewUrl: plan.file.preview?.url }],
  };
}

export type SurveyReceipt = 'filled' | 'occupied' | 'rejected' | 'unknown';
export function surveyPhotoReceipt(raw: unknown, path: string, session: string, schema?: Schema): SurveyReceipt {
  const parsed = payload(raw, schema);
  const body = parsed?.body;
  if (!body || ('formSessionId' in body && body.formSessionId !== session) ||
      !Array.isArray(body.results) || body.results.length !== 1) return 'unknown';
  const [row] = body.results;
  if (!record(row) || row.path !== path || row.repeatInstanceId != null ||
      ('formSessionId' in row && row.formSessionId !== session) || row.operation === 'append_repeat') return 'unknown';
  if (!parsed.isError && body.status === 'completed' && row.status === 'applied' && row.validation === 'valid' &&
      (!('mutation' in row) || row.mutation === 'modified') && !row.code) return 'filled';
  if (body.status === 'confirmation_required' && row.status === 'confirmation_required' &&
      row.mutation === 'not_modified' && row.code === 'OVERWRITE_CONFIRMATION_REQUIRED') return 'occupied';
  if (body.status !== 'failed' || !['rejected', 'failed'].includes(String(row.status)) || row.mutation === 'modified') return 'unknown';
  if (row.code === 'IMAGE_NOT_EMPTY_OR_BUSY') return 'occupied';
  return row.status === 'rejected' && row.mutation === 'not_modified' ? 'rejected' : 'unknown';
}

/** Call only after permission. The dimensions follow the page's createImageBitmap(original) contract. */
export async function writeSurveyPhoto(plan: SurveyPhotoPlan, signal: AbortSignal, beforeDispatch: () => void): Promise<SurveyReceipt> {
  const source = plan.file.localImage;
  const blob = source.original;
  if (blob.size < 1 || blob.size > MAX_BYTES) throw new UserFacingError('The original exceeds the Survey123 file limit. No image was sent.');
  signal.throwIfAborted();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  signal.throwIfAborted();
  const info = inspectImage(bytes);
  if (bytes.byteLength !== blob.size || info.mediaType !== source.mediaType ||
      info.mediaType !== validateAttachmentFile(plan.file.name, blob.size) || Math.max(info.width, info.height) > MAX_EDGE) {
    throw new UserFacingError('The original image type or dimensions do not meet the Survey123 limits. No image was sent.');
  }
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(blob); }
  catch { throw new UserFacingError('The original photo could not be decoded. No image was sent.'); }
  try {
    if (bitmap.width !== source.width || bitmap.height !== source.height || Math.max(bitmap.width, bitmap.height) > MAX_EDGE) {
      throw new UserFacingError('The original photo dimensions do not match its bytes. No image was sent.');
    }
  } finally { bitmap.close(); }
  signal.throwIfAborted();
  const args = pageArguments(plan, bytesBase64(bytes));
  if (!valid(plan.writer.inputSchema, args)) throw new UserFacingError('The image does not match the original Survey123 tool schema. No image was sent.');
  const latest = await snapshot(plan, signal);
  if (latest.formSessionId !== plan.formSessionId || !latest.questions.some((q) => q.path === plan.path && q.label === plan.label)) throw changed();
  await verifySurveyDocument(plan, signal);
  signal.throwIfAborted();
  beforeDispatch();
  try {
    const raw = await executeTabTool(plan.writer.name, args, plan.frameId, plan.tabId, pinnedOptions(plan, plan.writer));
    signal.throwIfAborted();
    return surveyPhotoReceipt(raw, plan.path, plan.formSessionId, plan.writer.outputSchema);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof UserFacingError) throw error;
    return 'unknown'; // The site may have performed the write before the connection failed.
  }
}

export function surveyReceiptText(question: SurveyPhotoQuestion, receipt: SurveyReceipt): string {
  const target = `"${question.label}" (${question.path})`;
  switch (receipt) {
    case 'filled': return `The page confirmed that ${target} was filled. The survey was not submitted.`;
    case 'occupied': return `${target} already has a photo or is processing a file. No photo was replaced. The survey was not submitted.`;
    case 'rejected': return `The page rejected the write to ${target}. No photo was changed. The survey was not submitted.`;
    case 'unknown': return `The write to ${target} was attempted, but its outcome is unconfirmed. Check the field before retrying. The survey was not submitted.`;
  }
}
