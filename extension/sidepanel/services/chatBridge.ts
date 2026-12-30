/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { postToBackend, streamChat } from './backendBridge.js';
import { getSpotlightFence, resetOnDeviceChat, sendOnDeviceChat } from './promptApiBackend.js';
import { type ChatTurnRequest, type ChatTurnResponse, UserFacingError } from '../types/index.js';
import {
  AttachmentValidationError, isImageAttachment, MAX_CHAT_BODY_BYTES, MAX_IMAGE_CHAT_BODY_BYTES,
  ON_DEVICE_IMAGE_NOTICE, validateAttachments, validateImageSubmission,
} from '../../../shared/attachments.ts';
import { hasFormToolImages, validateFormToolImages } from '../../../shared/formToolImages.ts';

/**
 * Routes a chat turn to where the user asked for it to run: the browser's
 * built-in model through the Prompt API, or the local server. Both take the
 * same request and answer with the same shape, so the agent loop does not care
 * which one runs. Both stream: `onText` gets the text of the turn so far as it
 * is written.
 */
export async function sendChatTurn(
  request: ChatTurnRequest,
  options: {
    signal?: AbortSignal;
    onDevice?: boolean;
    onText?: (text: string) => void;
    /** For a checkpoint summary, return the first tool request without continuing the model loop. */
    stopOnToolCall?: boolean;
  } = {}
): Promise<ChatTurnResponse> {
  const { signal, onDevice = false, onText, stopOnToolCall } = options;
  try {
    const attachments = validateAttachments(request.attachments);
    const submission = validateImageSubmission(request.imageSubmission);
    const hasImages = attachments.some(isImageAttachment);
    const formImages = hasFormToolImages(request.toolResponses);
    if (formImages) {
      if (onDevice) throw new UserFacingError('The on-device model does not accept Survey123 tool-result images. No illustration batch was delivered.');
      if (request.message !== undefined) throw new UserFacingError('Form illustrations must answer a tool call, not a user message.');
      validateFormToolImages(request.toolResponses);
    }
    if ((hasImages || submission) && onDevice) throw new UserFacingError(ON_DEVICE_IMAGE_NOTICE);
    if (submission && (request.toolResponses || (submission.mode === 'submit' && attachments.length))) {
      throw new UserFacingError('The file-only request contained file data or tool results. No request was sent.');
    }
    if (attachments.length > 0 || request.attachmentChat || submission || formImages) {
      if (attachments.length > 0 && request.toolResponses) {
        throw new UserFacingError('Attach files to a user message, not to tool results.');
      }
      request = { ...request, attachmentChat: true, ...(attachments.length > 0 && { attachments }) };
      const maxBytes = hasImages || formImages ? MAX_IMAGE_CHAT_BODY_BYTES : MAX_CHAT_BODY_BYTES;
      if (!onDevice && new TextEncoder().encode(JSON.stringify(request)).byteLength > maxBytes) {
        throw new UserFacingError(formImages ? 'The Survey123 illustration batch exceeds the 6 MiB request limit. No batch was delivered.'
          : `The message, files or tool data exceed the ${maxBytes / 1024 / 1024} MiB request limit. Use smaller files or start a new chat.`);
      }
    }
  } catch (error) {
    if (error instanceof AttachmentValidationError) throw new UserFacingError(error.message);
    throw error;
  }
  if (onDevice) {
    // A new message with no chatId starts a new chat. Without an id here, the
    // on-device backend would carry on with whichever tab's chat it holds.
    // The server makes its own id, so only this path needs one.
    return sendOnDeviceChat(
      {
        ...request,
        chatId: request.chatId || (request.toolResponses ? undefined : crypto.randomUUID()),
      },
      { signal, onText, stopOnToolCall }
    );
  }
  return streamChat('/api/chat', request, { signal, onText });
}

/**
 * How untrusted tool results are spotlighted for whatever answers the turn:
 * the server's model decodes base64, the on-device model does not, so its
 * results are fenced instead.
 */
export function getSpotlighting(onDevice = false): string | undefined {
  return onDevice ? getSpotlightFence() : undefined;
}

/**
 * Ends one conversation on the backend that holds it, so it stops taking up
 * context there. Other tabs' conversations are left alone.
 */
export function endChat(chatId: string, { onDevice = false }: { onDevice?: boolean } = {}): void {
  if (onDevice) {
    resetOnDeviceChat(chatId);
  } else {
    void postToBackend('/api/chat/reset', { chatId }).catch(() => {});
  }
}

/** Ends every conversation on one backend. */
export function endAllChats({ onDevice = false }: { onDevice?: boolean } = {}): void {
  if (onDevice) {
    resetOnDeviceChat();
  } else {
    void postToBackend('/api/chat/reset', {}).catch(() => {});
  }
}
