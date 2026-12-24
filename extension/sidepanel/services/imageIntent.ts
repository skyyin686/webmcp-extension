/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { MAX_ATTACHMENTS, type ImagePurpose } from '../../../shared/attachments.ts';
import type { AttachmentSummary, ImageChoice } from '../types/index.js';

type Route = { kind: 'ready'; choice: ImageChoice } |
  { kind: 'ask'; suggestedMode?: ImagePurpose; ids: string[] };

const noun = '(?:images?|pictures?|photos?|screenshots?|receipts?|files?|attachments?|originals?)';
const cnNoun = '(?:图片|照片|截图|图像|原图|凭证|发票|附件|原文件|图|file)';
const cnObject = `(?:这|那|该|这些|所有|全部|两张|三张|张|个|份|第[一二三123]张|上面|之前|刚才|的|原始|\\s)*${cnNoun}`;
const sendVerb = '(?:上传|提交|附上|发送|传入|传给|附加|上傳|提交給)';
const sendImage = new RegExp(
  `${sendVerb}\\s*${cnObject}(?!中|里|的(?:信息|文字|内容|金额|数据))|` +
  `${cnObject}(?:文件|原件|本身)?\\s*(?:(?:作为|作為|当作|当成)\\s*(?:tool|工具|表单)?\\s*(?:的)?\\s*(?:输入)?\\s*(?:附件|参数|凭证|凭据)|原样|直接|一起|也|文件|给网站|\\s)*${sendVerb}|` +
  `\\b(?:upload|attach|send|submit)\\s+(?:(?:this|that|the|these|those|my|both|all|original|selected|previous|first|second|third|two|three)\\s+)*${noun}\\b|` +
  `\\b(?:use|pass)\\s+(?:(?:this|the|these|my|original)\\s+)*${noun}\\s+as\\s+(?:an?\\s+)?(?:tool\\s+)?(?:attachment|argument|parameter)`, 'i'
);
const readImage = new RegExp(
  `(?:识别|识图|读图|看图|读取|提取|分析|比较|对比|描述|查看)\\s*(?:${cnObject}|金额|地址|字段|内容|文字|信息|数据)|` +
  `(?:根据|依据|按照|参考|从)\\s*${cnObject}\\s*(?:中|里|上|的|填写|填入|填表|识别|提取|分析)|` +
  `(?:图[片像]?|凭证|截图)[中里](?:的)?(?:信息|文字|内容|金额|数据|字段)|` +
  `\\b(?:read|extract|inspect|describe|compare|analy[sz]e|identify|recognize|transcribe)\\s+(?:(?:this|these|that|the|my|both|all|two|three|first|second|third|previous)\\s+)*(?:${noun}|amount|fields?|text|values?|contents?)\\b|` +
  `\\b(?:based on|according to)\\s+(?:the |this )?${noun}\\b|\\b(?:what|which|and)\\b.{0,24}\\b(?:colou?r|amount|text|shown|visible)\\b`, 'i'
);
const uncertainty = /不要|不能|不用|(?<!识)别(?=再|把|将|发|传|上|附|提|识|读|看|分析)|禁止|无需|不必|不需要|是否|要不要|如果|假如|而不是|而非|不是|不想|说[过的是]?|[“”「」"]|\b(?:not|never|without|instead of|unless|if|whether|says?|said)\b|n['’]t\b/i;
const discussesSubmission = /如何|怎么|怎样|为什么|解释|教程|举例|能否|支持|可以.{0,40}吗|网页上|网站上的|\b(?:how (?:to|do|can|would)|tell me|example|explain|could i|should i|can i|what happens)\b/i;
const fieldContent = /(?:中的?|里的?|上[的面]|上的|的)(?:内容|文字|信息|金额|数据|字段)|\b(?:contents?|text|data|amount|fields?)\s+(?:of|from)\b/i;
const plural = /所有|全部|这[些两三]|[两三]张|\b(?:all|both|these images|these files|compare|images|photos|screenshots)\b|对比|比较/i;
const positions: Record<string, number> = { '一': 0, '二': 1, '三': 2, '1': 0, '2': 1, '3': 2, first: 0, second: 1, third: 2 };

/** A literal instruction to place the file itself in a named field, not its text in a form. */
export function namedPhotoQuestion(prompt: string): string | undefined {
  const text = prompt.trim().replace(/[，,]\s*(?:也)?(?:不要|不用|不)(?:覆盖(?:已有|旧)?照片|提交(?:整份)?调查)[。.!！]?$/u, '')
    .replace(/[，,]\s*(?:不要|不用|不)覆盖(?:已有|旧)?照片$/u, '');
  const match = /^(?:请\s*)?(?:把|将)\s*(?:这张|选中的|当前的|该)?\s*(?:图片|照片|截图|原图|file)\s*(?:本身)?\s*(?:填写到|填入|填到|放入|添加到|上传到)\s*([“「‘"'])([^“”「」‘’"'\r\n]{1,256})([”」’"'])\s*(?:这一|这道|该|这个)?(?:题目|问题|题|字段)?(?:中|里|内)?[。.!！]?$/iu.exec(text) ??
    /^(?:please\s+)?(?:put|place|attach|upload)\s+(?:this|the|my)\s+(?:original\s+)?(?:photo|image|file)\s+(?:in|into|to)\s+(?:the\s+)?(["'])([^"'\r\n]{1,256})(["'])\s+(?:field|question)[.!]?$/iu.exec(text);
  if (!match) return undefined;
  const closing: Record<string, string> = { '“': '”', '「': '」', '‘': '’', '"': '"', "'": "'" };
  return closing[match[1]] === match[3] ? match[2].trim() || undefined : undefined;
}

export function requestsMissingImage(prompt: string): boolean {
  return !!namedPhotoQuestion(prompt) || /\batt_[0-9a-f-]{36}\b/i.test(prompt) || (sendImage.test(prompt) &&
    /图片|截图|照片|原图|凭证|发票|\b(?:images?|screenshots?|photos?|receipts?)\b/i.test(prompt) &&
    !uncertainty.test(prompt) && !discussesSubmission.test(prompt) && !fieldContent.test(prompt));
}

/** Classify only the user's words. Filenames and IDs are selectors, not instructions. */
export function routeImageIntent(prompt: string, images: readonly AttachmentSummary[], newIds: readonly string[]): Route {
  if (prompt.length > 4096) return { kind: 'ask', ids: [] };
  const lowerPrompt = prompt.toLowerCase();
  const names = new Map<string, string[]>();
  for (const image of images) {
    for (const key of [image.name.toLowerCase(), image.id.toLowerCase()]) {
      if (lowerPrompt.includes(key)) names.set(key, [...(names.get(key) ?? []), image.id]);
    }
  }
  const keys = [...names.keys()].sort((a, b) => b.length - a.length).map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const refs: string[][] = [];
  // A token index only points at our own matches, never at raw user text.
  const clean = prompt.replace(/[\uE000\uE001]/g, '');
  const marked = keys.length ? clean.replace(new RegExp(`(?<![a-z\\d_.-])(?:${keys.join('|')})(?![a-z\\d_.-])`, 'gi'), (match) => {
    refs.push(names.get(match.toLowerCase()) ?? []);
    return `\uE000${refs.length - 1}\uE001`;
  }) : clean;
  const words = (s: string) => s.replace(/["“「]?\uE000\d+\uE001["”」]?/g, ' file ').replace(/\s+/g, ' ').trim();
  const clauses = marked.split(/[,，。;；\n]|并且|并(?=把|将|附|上传|提取|识别)|然后|\band\b/i);
  // Simple prohibitions such as "do not analyze it, upload the photo" narrow
  // authorization. More complicated negation stays a question for the user.
  const noRead = /^(?:请)?(?:不要|不用|无需|不必|不用再|不需要)(?:模型)?(?:去|再)?(?:识别|识图|分析|读图|读取|看图)(?:图片|照片|截图|内容|它)?$|^(?:do not|don't|never)\s+(?:read|analyze|inspect)\s+(?:it|the image|the photo)[.!]?$/i;
  const noSubmit = /^(?:请)?(?:不要|不用|无需|不必|不需要)(?:把)?(?:图片|原图)?(?:上传|提交|发送)(?:图片|原图|附件)?$|^(?:do not|don't|never)\s+(?:upload|send|attach)\s+(?:it|the image|the original)[.!]?$/i;
  const positive = clauses.filter((s) => !noRead.test(words(s)) && !noSubmit.test(words(s)));
  const send = positive.filter((s) => sendImage.test(words(s)) && !fieldContent.test(words(s)));
  const read = positive.filter((s) => readImage.test(words(s)) && !/(?:文件|附件)名|\bfile\s?names?\b/i.test(words(s)));
  const instruction = words(positive.join(' '));
  const conflict = (send.length && clauses.some((s) => noSubmit.test(words(s)))) ||
    (read.length && clauses.some((s) => noRead.test(words(s))));
  const mode = namedPhotoQuestion(words(marked)) ? 'submit' : conflict || uncertainty.test(instruction) || (send.length && discussesSubmission.test(instruction))
    ? undefined : send.length ? (read.length ? 'both' : 'submit') : read.length ? 'read' : undefined;
  const current = images.filter((file) => newIds.includes(file.id));
  function select(s: string): string[] {
    const text = words(s);
    if (/\batt_[\w-]+|[\w.-]+\.(?:png|jpe?g|webp)\b|第(?![一二三123]张)\S{1,4}张|\b(?:fourth|fifth)\b/i.test(text)) return [];
    if (/其他(?:聊天|标签)|另一个(?:对话|标签)|任意一|其中一|任选|\b(?:another (?:chat|tab)|one of|only one|some of|except|excluding)\b/i.test(text)) return [];
    const historyOnly = /之前|上次|上一张|以前|历史|\b(?:previous|earlier|last time)\b/i.test(text);
    const candidates = historyOnly ? images.filter((file) => !newIds.includes(file.id)) : current.length ? current : images;
    let ids: string[] = [];
    for (const match of s.matchAll(/\uE000(\d+)\uE001|第([一二三123])张|\b(first|second|third)\b/gi)) {
      const named = match[1] !== undefined ? refs[Number(match[1])] : [candidates[positions[(match[2] ?? match[3]).toLowerCase()]]?.id];
      if (named.length !== 1 || !named[0]) return [];
      if (!ids.includes(named[0])) ids.push(named[0]);
    }
    if (!ids.length && (candidates.length === 1 || plural.test(text))) ids = candidates.map((file) => file.id);
    if ((/(?<!第)[两二2]张|\b(?:both|two) (?:images|files|photos)\b/i.test(text) && ids.length !== 2) ||
        (/(?<!第)[三3]张|\bthree (?:images|files|photos)\b/i.test(text) && ids.length !== 3)) return [];
    return ids.length <= MAX_ATTACHMENTS ? ids : [];
  }
  const ids = select(marked);
  if (!mode || !ids.length) return { kind: 'ask', suggestedMode: mode, ids };
  if (mode === 'both' && ids.length > 1) {
    const readIds = select(read.join(' '));
    const submitIds = select(send.join(' '));
    // With several files, do not silently give one operation the other operation's images.
    if (!readIds.length || !submitIds.length || read.some((s) => send.includes(s)) ||
        clauses.some((s) => !read.includes(s) && !send.includes(s) && /\uE000|第[一二三123]张|\b(first|second|third)\b/i.test(s))) {
      return { kind: 'ask', suggestedMode: mode, ids: [] };
    }
    return { kind: 'ready', choice: { mode, ids: submitIds, readIds } };
  }
  return { kind: 'ready', choice: { mode, ids } };
}
