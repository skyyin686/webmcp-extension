/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';

import { streamText } from 'ai';
import type { ModelMessage } from 'ai';

import { buildSystemInstruction } from '../shared/systemPrompt.ts';
import {
  AttachmentValidationError, attachmentImageBytes, imageByteLength, MAX_CHAT_BODY_BYTES, MAX_CHAT_IMAGE_BYTES,
  MAX_IMAGE_CHAT_BODY_BYTES, validateAttachments, validateImageSubmission,
} from '../shared/attachments.ts';
import { hasFormToolImages, validateFormToolImages } from '../shared/formToolImages.ts';
import { validateImageAttachments, validateImagePixels } from './attachments.ts';
import { describeModel, loadProviders } from './providers.ts';
import { appendTurnMessages, buildTools, checkFormCallIds, getPendingToolCalls, hasPendingToolCalls, omitPreviousImages } from './tools.ts';
import type { ToolDeclaration, ToolResponse } from './tools.ts';
import {
  loadDotEnv,
  getEnv,
  ensureAuthToken,
  isAllowedOrigin,
  validateAuthToken,
  authorizeLogsRequest,
  createLogsSession,
  buildLogsSessionCookie,
} from './security.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(__dirname, '../.env');

const env = loadDotEnv(envPath);
const authToken = ensureAuthToken(env, envPath);
const allowedExtensionId = getEnv(env, 'ALLOWED_EXTENSION_ID');

/**
 * Which provider and model answer a turn is settled here, from `.env`, and is
 * never taken from the side panel. Set `MODEL=openai:gpt-4o`,
 * `MODEL=anthropic:claude-sonnet-4-5` or `MODEL=google:gemini-3.6-flash`; a
 * bare model name is read as Google's, so older `.env` files still work.
 */
const providerConfig = loadProviders(env);
const activeModel = describeModel(providerConfig);
const languageModel = providerConfig.model;

if (providerConfig.problem) {
  console.error(`⚠️  ${providerConfig.problem}`);
} else {
  console.log(`🤖 Answering with ${activeModel}`);
}

const MAX_CHAT_SESSIONS = 100;
const MAX_STORED_IMAGE_BYTES = 64 * 1024 * 1024;
/**
 * Each chat's conversation. Map order is insertion order, so the first key is
 * the least recently used chat, the one to evict.
 */
interface ChatSession {
  history: ModelMessage[];
  attachmentChat: boolean;
  imageBytes: number;
  hasFormImages?: boolean;
  /** During a metadata-only turn even tool continuations must not replay earlier vision inputs. */
  metadataStart?: number;
}
const chatSessions = new Map<string, ChatSession>();
const logs: Array<Record<string, unknown>> = [];
/** Open log dashboard streams. */
const logClients = new Set<http.ServerResponse>();

// Log entries contain full prompts and scraped page content. The dashboard is
// authenticated, but set WEBMCP_LOG_REDACT_BODIES=1 to keep bodies out of the
// in-memory buffer altogether (useful when screen-sharing or recording demos).
const redactLogBodies = /^(1|true|yes)$/i.test(getEnv(env, 'WEBMCP_LOG_REDACT_BODIES') ?? '');

const REDACTED_NOTICE = '[redacted: WEBMCP_LOG_REDACT_BODIES is enabled]';

interface ServerLogEntry {
  startTime?: number;
  privateChat?: boolean;
  [key: string]: unknown;
}

/**
 * Keeps a request in the log buffer and sends it to open dashboards.
 */
function recordServerLog(logEntry: ServerLogEntry): Record<string, unknown> {
  const { startTime, privateChat, ...rest } = logEntry;
  const durationMs = startTime ? Math.round(performance.now() - startTime) : 0;
  const entry: Record<string, unknown> = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    durationMs,
    ...rest,
  };

  if (redactLogBodies || privateChat) {
    const notice = privateChat ? '[redacted: chat contains attachments]' : REDACTED_NOTICE;
    if (entry.requestPayload !== undefined && entry.requestPayload !== null) {
      entry.requestPayload = notice;
    }
    if (entry.responsePayload !== undefined && entry.responsePayload !== null) {
      entry.responsePayload = notice;
    }
    if (privateChat && entry.error !== undefined) entry.error = notice;
  }

  logs.push(entry);
  if (logs.length > 500) {
    logs.shift();
  }
  const eventData = `data: ${JSON.stringify({ type: 'log', log: entry })}\n\n`;
  for (const clientRes of logClients) {
    try {
      clientRes.write(eventData);
    } catch {
      logClients.delete(clientRes);
    }
  }
  return entry;
}

/**
 * Untrusted tool results reach this server Base64-encoded by the side panel
 * (see applySpotlighting in extension/sidepanel/services/toolResults.ts).
 */
const SPOTLIGHTING = {
  format: 'Base64-encoded',
  howToRead: 'Decode the base64 data',
};

/**
 * Builds an Error the request handler can turn into a specific status code.
 */
function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

class ModelToolCallError extends Error {
  readonly code: 'INVALID_TOOL_CALL' | 'TOOL_STATE_MISMATCH';

  constructor(invalid: boolean) {
    super(invalid
      ? 'The model requested an unavailable tool or malformed tool input. The extension did not run those invalid calls. Please try again.'
      : 'The model tool-call state is inconsistent. No further tools were run. Start a new chat before retrying.');
    this.name = 'ModelToolCallError';
    this.code = invalid ? 'INVALID_TOOL_CALL' : 'TOOL_STATE_MISMATCH';
  }
}

/**
 * The body of a chat request. It comes from the network, so every field is
 * checked before use.
 */
interface ChatRequestBody {
  chatId?: string;
  message?: unknown;
  attachments?: unknown;
  imageSubmission?: unknown;
  attachmentChat?: boolean;
  resume?: boolean;
  toolResponses?: ToolResponse[];
  tools?: ToolDeclaration[];
}

function parseJsonBody(req: http.IncomingMessage, maxBytes = MAX_CHAT_BODY_BYTES): Promise<ChatRequestBody> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      // Stop reading, but leave the socket open so the handler can still
      // write a response instead of the client seeing a connection reset.
      req.pause();
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail(httpError(413, `Request body exceeds the ${maxBytes} byte limit.`));
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => fail(httpError(400, 'Could not read the request body.')));

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const body = Buffer.concat(chunks).toString('utf-8');
      try {
        const parsed = body ? JSON.parse(body) : {};
        const hasImages = Array.isArray(parsed?.attachments) && parsed.attachments.some(
          (item: unknown) => item && typeof item === 'object' && 'kind' in item && item.kind === 'image'
        );
        if (size > MAX_CHAT_BODY_BYTES && !hasImages && !hasFormToolImages(parsed?.toolResponses)) {
          reject(httpError(413, `Requests without image attachments must not exceed ${MAX_CHAT_BODY_BYTES} bytes.`));
          return;
        }
        resolve(parsed);
      } catch {
        reject(httpError(400, 'Request body is not valid JSON.'));
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const origin = req.headers.origin;
  const isAllowed = isAllowedOrigin(origin, url.pathname, allowedExtensionId);

  if (isAllowed && origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-WebMCP-Auth, Authorization');
  }

  if (req.method === 'OPTIONS') {
    if (!isAllowed) {
      console.warn(`  🚫 Blocked CORS preflight from unauthorized origin: "${origin || 'none'}" to ${url.pathname}`);
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: Origin is not authorized' }));
      return;
    }
    res.writeHead(204);
    res.end();
    return;
  }

  console.log(`\n📥 [${req.method}] ${url.pathname} (origin: ${origin || 'none'})`);

  // Declared before the try so the catch block can always read it; when this
  // lived inside the try, an early throw made the error handler itself throw.
  const startTime = performance.now();
  let privateChat = false;

  try {
    if (url.pathname.startsWith('/api/')) {
      // 1. Origin verification
      if (!isAllowed) {
        console.warn(`  🚫 Blocked API request from unauthorized origin: "${origin || 'none'}"`);
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 403,
          error: `Forbidden: Origin "${origin || 'none'}" is not an authorized Chrome extension.`,
        });
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden: Request origin is not an authorized Chrome extension.' }));
        return;
      }

      // 2. Auth token verification
      if (!validateAuthToken(req.headers, authToken)) {
        // Deliberately does not echo the rejected value: it is attacker
        // supplied, and these logs get screen-shared and pasted into issues.
        console.warn('  🔒 Unauthorized API request: missing or invalid WebMCP auth token.');
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 401,
          error: 'Unauthorized: Missing or invalid WebMCP auth token.',
        });
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: Missing or invalid WebMCP auth token.' }));
        return;
      }
    }

    if (url.pathname === '/logs' && req.method === 'GET') {
      if (!isAllowed) {
        console.warn(`  🚫 Blocked /logs request from unauthorized origin: "${origin || 'none'}"`);
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden: Origin is not authorized to access logs.' }));
        return;
      }

      // An absent Origin header is trivially forged by any local process, so the
      // origin check above is not sufficient on its own. Require a token or an
      // established dashboard session.
      const queryToken = url.searchParams.get('token');
      const { authorized, viaSession } = authorizeLogsRequest(
        { headers: req.headers, queryToken },
        authToken
      );

      if (!authorized) {
        console.warn('  🔒 Blocked unauthenticated /logs request.');
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(
          JSON.stringify({
            error:
              'Unauthorized: the log dashboard requires an auth token. Open the URL printed by the server on startup, or append ?token=<WEBMCP_AUTH_TOKEN>.',
          })
        );
        return;
      }

      // Exchange a valid token for an HttpOnly session cookie so the token stops
      // travelling in URLs (and out of browser history / referrers).
      if (!viaSession) {
        res.setHeader('Set-Cookie', buildLogsSessionCookie(createLogsSession()));
      }

      if (queryToken) {
        const cleanUrl = new URL(url);
        cleanUrl.searchParams.delete('token');
        res.writeHead(302, {
          Location: `${cleanUrl.pathname}${cleanUrl.search}`,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        });
        res.end();
        return;
      }

      const noStoreHeaders = {
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      };

      if (url.searchParams.get('stream') === 'true') {
        res.writeHead(200, {
          ...noStoreHeaders,
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        });
        res.socket?.setNoDelay(true);
        res.write(`data: ${JSON.stringify({ type: 'init', logs })}\n\n`);
        logClients.add(res);
        req.on('close', () => {
          logClients.delete(res);
        });
        return;
      }

      if (url.searchParams.get('json') === 'true') {
        res.writeHead(200, { 'Content-Type': 'application/json', ...noStoreHeaders });
        res.end(JSON.stringify({ logs }));
        return;
      }

      // Log payloads are attacker-controlled (tool names and results come from
      // arbitrary pages). A nonce-based CSP means that even if an escaping bug
      // slipped through, injected markup could not execute or phone home.
      const nonce = randomBytes(16).toString('base64');
      const html = fs
        .readFileSync(path.join(__dirname, 'logs.html'), 'utf-8')
        .replaceAll('__CSP_NONCE__', nonce);

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': [
          "default-src 'none'",
          `script-src 'nonce-${nonce}'`,
          "style-src 'unsafe-inline'",
          "connect-src 'self'",
          "img-src 'none'",
          "form-action 'none'",
          "frame-ancestors 'none'",
          "base-uri 'none'",
        ].join('; '),
        ...noStoreHeaders,
      });
      res.end(html);
      return;
    }

    if (url.pathname === '/api/chat/reset' && req.method === 'POST') {
      const { chatId } = await parseJsonBody(req);
      if (chatId) {
        chatSessions.delete(chatId);
      } else {
        chatSessions.clear();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    if (url.pathname === '/api/chat' && req.method === 'POST') {
      const { message, attachments: rawAttachments, imageSubmission: rawSubmission, attachmentChat, resume, toolResponses, tools, chatId } = await parseJsonBody(req, MAX_IMAGE_CHAT_BODY_BYTES);
      const currentChatId = chatId || randomUUID();
      const baseSession = chatSessions.get(currentChatId);
      const includesAttachments = rawAttachments !== undefined && (!Array.isArray(rawAttachments) || rawAttachments.length > 0);
      const carriesFormImages = hasFormToolImages(toolResponses);
      privateChat = baseSession?.attachmentChat === true || attachmentChat === true || includesAttachments || rawSubmission !== undefined || carriesFormImages;
      const imageSubmission = validateImageSubmission(rawSubmission);
      const attachments = validateAttachments(rawAttachments);
      if (toolResponses !== undefined && !Array.isArray(toolResponses)) throw httpError(400, 'toolResponses must be an array.');
      if (imageSubmission && (toolResponses !== undefined || typeof message !== 'string' ||
          (imageSubmission.mode === 'submit' && attachments.length))) {
        throw httpError(400, 'A file-only submission needs a user message and file references, not file contents or tool results.');
      }
      if (resume !== undefined && typeof resume !== 'boolean') throw httpError(400, 'resume must be a boolean.');
      if (resume && !baseSession) throw httpError(409, 'This chat is no longer on the server. Start a new chat and attach the files again.');
      if (attachmentChat !== undefined && typeof attachmentChat !== 'boolean') {
        throw httpError(400, 'attachmentChat must be a boolean.');
      }
      if (privateChat && message !== undefined && typeof message !== 'string') {
        throw httpError(400, 'A message accompanying attachments must be text.');
      }
      const toolContinuation = Array.isArray(toolResponses) && toolResponses.length > 0;
      if (attachments.length > 0 && toolContinuation) {
        throw httpError(400, 'Attach files to a user message, not to tool results.');
      }
      if (privateChat && !baseSession && attachments.length === 0 && !imageSubmission) {
        throw httpError(409, 'This attachment chat is no longer on the server. Start a new chat and attach the files again.');
      }
      const formImages = validateFormToolImages(toolResponses);
      if (carriesFormImages && toolResponses) {
        if (message !== undefined || baseSession?.metadataStart !== undefined) throw httpError(400, 'This turn does not accept a form illustration batch.');
        checkFormCallIds(baseSession?.history ?? [], toolResponses);
      }
      const hasFormImages = carriesFormImages || (toolContinuation && !!baseSession?.hasFormImages);
      const turnModel = hasFormImages ? providerConfig.formImageModel : languageModel;
      if (hasFormImages && !turnModel) {
        throw httpError(400, 'The configured model or provider interface does not support images inside tool results. No form illustration batch was delivered.');
      }
      const retainedImageBytes = toolContinuation ? baseSession?.imageBytes ?? 0 : 0;
      const imageBytes = retainedImageBytes + attachmentImageBytes(attachments) + formImages.reduce((sum, f) => sum + imageByteLength(f.data), 0);
      if (imageBytes > MAX_CHAT_IMAGE_BYTES) {
        throw httpError(413, hasFormImages ? 'This form illustration batch exceeds the 16 MiB chat image budget. Batch not delivered.'
          : 'Images in one chat must total 16 MiB or less. Start a new chat to attach more images.');
      }
      const usesVision = imageBytes > 0;
      if (usesVision && !providerConfig.imageInput) {
        throw httpError(400, providerConfig.imageInputProblem || 'Image input is not enabled for this model.');
      }
      await validateImageAttachments(attachments);
      for (const image of formImages) {
        try { await validateImagePixels(image); } catch (error) {
          if (!(error instanceof AttachmentValidationError)) throw error;
          throw httpError(400, `Invalid image pixels or metadata at ${image.ref}. No form illustration batch was delivered.`);
        }
      }
      if (hasFormImages && chatSessions.get(currentChatId) !== baseSession) {
        throw httpError(409, 'The pending form read changed while validating the illustration batch. Batch not delivered.');
      }

      if (!turnModel) {
        const problem = providerConfig.problem || 'No model is configured on the backend server.';
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 400,
          startTime,
          privateChat,
          error: problem,
        });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: problem }));
        return;
      }

      if (message === undefined && attachments.length === 0 && !toolContinuation) {
        const problem = 'A chat turn needs a `message`, attachments or `toolResponses`.';
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 400,
          startTime,
          privateChat,
          error: problem,
        });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: problem }));
        return;
      }

      let baseHistory = baseSession?.history ?? [];

      if (message === undefined && attachments.length === 0 && !hasPendingToolCalls(baseHistory)) {
        const problem = baseSession
          ? 'This chat exists, but the model is not waiting for tool results. Check whether the requested action already completed before trying again.'
          : 'This chat is no longer on the server. Start a new chat.';
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 409,
          startTime,
          privateChat,
          reasonCode: baseSession ? 'TOOL_STATE_MISMATCH' : 'CHAT_NOT_FOUND',
          chatExists: Boolean(baseSession),
          error: problem,
        });
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: problem, code: baseSession ? 'TOOL_STATE_MISMATCH' : 'CHAT_NOT_FOUND' }));
        return;
      }

      let storedImageBytes = [...chatSessions.values()].reduce((total, session) => total + session.imageBytes, 0)
        - (baseSession?.imageBytes ?? 0) + imageBytes;
      while ((!baseSession && chatSessions.size >= MAX_CHAT_SESSIONS) || storedImageBytes > MAX_STORED_IMAGE_BYTES) {
        const oldestKey = [...chatSessions.keys()].find((key) => key !== currentChatId);
        if (oldestKey === undefined) throw httpError(413, 'The image history is full. Start a new chat with fewer images.');
        storedImageBytes -= chatSessions.get(oldestKey)!.imageBytes;
        chatSessions.delete(oldestKey);
      }
      if (!toolContinuation && baseSession?.imageBytes) baseHistory = omitPreviousImages(baseHistory);

      const nextHistory = appendTurnMessages(baseHistory, { message, attachments, imageSubmission, toolResponses });
      const metadataStart = imageSubmission?.mode === 'submit' ? nextHistory.length - 1
        : toolContinuation ? baseSession?.metadataStart : undefined;
      const nextSession = { history: nextHistory, attachmentChat: privateChat, imageBytes, hasFormImages, metadataStart };
      chatSessions.delete(currentChatId);
      chatSessions.set(currentChatId, nextSession);

      if (!privateChat && tools && tools.length > 0) {
        console.log(`  Tools provided (${tools.length}):`, tools.map((t) => t.name).join(', '));
      }
      console.log(`  Answering a turn of ${nextHistory.length} message(s) with "${activeModel}"`);

      const clientGone = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) clientGone.abort();
      });

      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      res.socket?.setNoDelay(true);

      let fullText = '';
      let toolCallCounts = { requested: 0, invalid: 0, pending: 0 };
      try {
        const result = streamText({
          model: turnModel,
          ...(hasFormImages && { maxRetries: 0 }),
          ...(hasFormImages && providerConfig.spec?.providerId === 'openai' && { providerOptions: { openai: { store: false } } }),
          system: buildSystemInstruction(SPOTLIGHTING),
          messages: metadataStart === undefined ? nextHistory : nextHistory.slice(metadataStart),
          tools: buildTools(tools),
          ...(privateChat && {
            // The SDK otherwise logs the raw provider error, which can include the entire request.
            onError: () => { console.error('  Provider error: [redacted: chat contains attachments]'); },
          }),
          abortSignal: clientGone.signal,
        });

        for await (const part of result.fullStream) {
          if (part.type === 'text-delta') {
            // Only the new text goes out; the side panel joins the pieces.
            fullText += part.text;
            res.write(`${JSON.stringify({ delta: part.text })}\n`);
          } else if (part.type === 'error') {
            throw part.error;
          }
        }

        const [response, rawToolCalls] = await Promise.all([result.response, result.toolCalls]);
        const responseHistory = [...nextHistory, ...response.messages];
        const pendingIds = new Set(getPendingToolCalls(responseHistory).map((call) => call.toolCallId));
        const functionCalls = rawToolCalls
          .filter((call) => !call.invalid && !call.providerExecuted && pendingIds.has(call.toolCallId))
          .map((call) => ({
            id: call.toolCallId,
            name: call.toolName,
            args: call.input ?? {},
          }));
        toolCallCounts = {
          requested: rawToolCalls.length,
          invalid: rawToolCalls.filter((call) => call.invalid).length,
          pending: functionCalls.length,
        };
        if (functionCalls.length === 0 && rawToolCalls.some((call) => !call.providerExecuted)) {
          throw new ModelToolCallError(toolCallCounts.invalid > 0);
        }

        if (!clientGone.signal.aborted && chatSessions.get(currentChatId) === nextSession) {
          chatSessions.delete(currentChatId);
          chatSessions.set(currentChatId, { ...nextSession, history: responseHistory });
        }

        const finalPayload = {
          done: true,
          chatId: currentChatId,
          text: fullText,
          functionCalls,
        };
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 200,
          startTime,
          privateChat,
          toolCallCounts,
          requestPayload: { chatId: currentChatId, message, attachments, toolResponses, tools },
          responsePayload: finalPayload,
        });
        res.end(`${JSON.stringify(finalPayload)}\n`);
      } catch (err) {
        if (chatSessions.get(currentChatId) === nextSession) {
          const partial = fullText.trim();
          if (clientGone.signal.aborted && partial) {
            chatSessions.set(currentChatId, {
              ...nextSession,
              history: [...nextHistory, { role: 'assistant', content: [{ type: 'text', text: partial }] }],
            });
          } else if (baseHistory.length === 0) {
            chatSessions.delete(currentChatId);
          } else {
            chatSessions.set(currentChatId, { ...baseSession, history: baseHistory, attachmentChat: privateChat, imageBytes: retainedImageBytes,
              hasFormImages: toolContinuation && !!baseSession?.hasFormImages });
          }
        }
        if (clientGone.signal.aborted) {
          console.log('  Stopped: the side panel closed the connection.');
          res.end();
          return;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        const toolCallError = err instanceof ModelToolCallError ? err : undefined;
        console.error('  Streaming error:', privateChat ? '[redacted: chat contains attachments]' : errMsg);
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: toolCallError ? 502 : 500,
          startTime,
          privateChat,
          toolCallCounts,
          ...(toolCallError && { reasonCode: toolCallError.code }),
          requestPayload: { chatId: currentChatId, message, attachments, toolResponses, tools },
          error: errMsg,
        });
        res.end(
          `${JSON.stringify({
            error: toolCallError ? toolCallError.message : hasFormImages
              ? 'The model or gateway did not confirm processing the form illustration batch. Do not assume any illustration was seen.'
              : usesVision
              ? 'The model could not process this image conversation. Check that the configured model and gateway support image input, or try a smaller image.'
              : 'Something went wrong while processing your request. The error details have been logged.',
            ...(toolCallError ? { code: toolCallError.code } : usesVision ? { code: 'IMAGE_INPUT_FAILED' } : {}),
          })}\n`
        );
      }
      return;
    }

    console.warn(`  404 Not Found: ${url.pathname}`);
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  } catch (error) {
    const detail = (error instanceof Error && error.message) || String(error);
    // Only errors this file created with httpError() carry a status code, and
    // it is validated here because an out-of-range value would make writeHead
    // throw inside the catch, which would take the process down.
    const tagged = error instanceof AttachmentValidationError
      ? 400
      : (error as { statusCode?: unknown } | null)?.statusCode;
    const statusCode =
      typeof tagged === 'number' && Number.isInteger(tagged) && tagged >= 400 && tagged <= 499 ? tagged : 500;

    // A 4xx is the caller's own malformed request, so echoing the reason is
    // useful and safe. A 5xx stays generic: it can carry upstream API text or
    // filesystem paths.
    const clientMessage =
      statusCode >= 500 ? 'Internal server error. Check the server console for details.' : detail;

    if (statusCode >= 500) {
      console.error('  Server error:', privateChat ? '[redacted: chat contains attachments]' : detail);
    } else {
      console.warn(`  ${statusCode} Bad request: ${privateChat ? '[redacted: chat contains attachments]' : detail}`);
    }

    recordServerLog({
      method: req.method,
      path: url.pathname,
      statusCode,
      startTime,
      privateChat,
      error: detail,
    });
    if (!res.headersSent) {
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    }
    res.end(JSON.stringify({ error: clientMessage }));
  }
});

// loadDotEnv preserves keys verbatim, so these match the uppercase names the
// README documents. Do not add lowercase fallbacks: scripts/build.ts reads the
// uppercase keys, so accepting both here would let the server and the bundled
// side panel disagree about the port with nothing to signal it.
const HOST = getEnv(env, 'HOST') || '127.0.0.1';
const PORT = getEnv(env, 'PORT') || '3000';
server.listen(Number(PORT), HOST, () => {
  console.log(`🚀 Backend model server listening on http://${HOST}:${PORT}`);
  console.log(
    `📊 Log dashboard: http://${HOST}:${PORT}/logs?token=${encodeURIComponent(authToken)}`
  );
  console.log('   (the token is exchanged for a session cookie and stripped from the URL)');
  if (redactLogBodies) {
    console.log('   WEBMCP_LOG_REDACT_BODIES is on — request/response bodies will not be logged.');
  }
});
