/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Attachment, ImageAttachment, ImagePurpose, ImageSubmission, TextAttachment } from '../../../shared/attachments.ts';
import type { ToolOutcome } from '../../../shared/formToolImages.ts';

export interface WebMCPTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /**
   * A JSON Schema describing the structure of the tool's result. It is not
   * sent to the model: the side panel checks each result against it instead
   * (see `checkOutputSchema` in services/toolResults.ts).
   */
  outputSchema?: Record<string, unknown>;
  readOnlyHint?: boolean;
  untrustedContentHint?: boolean;
  /**
   * The page's declaration that running this tool has real-world consequences
   * that may not be reversible — paying, booking, sending, deleting. It is an
   * advisory hint from an untrusted source, so it is only ever used to ask for
   * *more* confirmation, never less.
   */
  consequentialHint?: boolean;
  frameId?: number;
}

export interface ToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * One turn of a chat, as both the local backend server and the on-device
 * Prompt API backend take it: either a user message or the tool responses for
 * the calls of the previous turn, always with the tools of the active page.
 */
export interface ChatTurnRequest {
  chatId?: string;
  message?: string;
  attachments?: Attachment[];
  imageSubmission?: ImageSubmission;
  /** A successful earlier turn exists and must not be silently replaced after server eviction/restart. */
  resume?: boolean;
  /** Sticky for this conversation: file-sharing permission rules and no server payload logging. */
  attachmentChat?: boolean;
  toolResponses?: Array<{
    functionResponse: {
      id?: string;
      name: string;
      response: ToolOutcome;
    };
  }>;
  tools?: ToolDeclaration[];
}

export interface ChatTurnResponse {
  chatId?: string;
  text?: string;
  functionCalls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
}

export interface ActivityEntry {
  id: number;
  name: string;
  done: boolean;
}

export interface ChatMessage {
  id: number;
  role: 'user' | 'ai' | 'error';
  text: string;
  attachments?: AttachmentSummary[];
  activityLogs?: ActivityEntry[];
  /** Written by the on-device model rather than the backend server. */
  onDevice?: boolean;
}

export interface AttachmentSummary {
  id: string;
  name: string;
  size: number;
  kind?: 'image';
  use?: ImagePurpose | 'not-sent';
  preview?: { url: string; width: number; height: number };
  /** Side-panel memory only. Never include this object in a model request. */
  localImage?: { original: Blob; mediaType: ImageAttachment['mediaType']; width: number; height: number; vision?: Blob };
}

export type AttachmentDraft = Omit<AttachmentSummary, 'use'> & { use?: ImagePurpose } & (
  | { status: 'reading' }
  | { status: 'ready'; attachment?: TextAttachment }
  | { status: 'error'; error: string }
);

export interface AttachmentToolConsent {
  /** Verified origin of the document that will receive the call, including iframe tools. */
  origin: string;
  /** The parameters to be sent. For original images the card shows a preview instead of Base64. */
  argumentsJson: string;
  originals?: Array<{ field: string; name: string; size: number; previewUrl?: string }>;
  replacement?: PhotoReplacementPreview;
}

/** Display data only. The page's one-use token never enters the permission card. */
export interface PhotoReplacementPreview {
  currentFiles: string[];
  proposedFile: string;
  expiresAt: number;
}

export interface ToolDocumentGuard {
  origin: string;
  schema: Record<string, unknown>;
  consequential: boolean;
  /** A Survey123 lookup or write must never follow navigation to fetch a result. */
  pinnedPath?: string;
  requireReadOnly?: boolean;
}

export interface SurveyPhotoQuestion {
  label: string;
  path: string;
}

export interface PendingSurveyQuestion {
  origin: string;
  photos: Array<Pick<AttachmentSummary, 'id' | 'name' | 'preview'> & { number: number }>;
  questions: SurveyPhotoQuestion[];
  choose: (paths: Array<string | null>) => void;
  cancel: () => void;
}

/**
 * A tool call waiting for the user to allow or deny it. It belongs to the tab
 * whose turn asked for it, so switching tabs puts it away rather than carrying
 * it over to a page that never asked for anything.
 */
export interface PendingToolPermission {
  toolName: string;
  formImageCount?: number;
  toolDescription?: string;
  /** The origin the tool belongs to, absent for a page that has none. */
  origin?: string;
  /**
   * The page marked this tool as doing something that may not be reversible.
   * The prompt is mandatory and cannot be remembered.
   */
  consequential?: boolean;
  attachmentConsent?: AttachmentToolConsent;
  /** Run the tool this once. */
  allow: () => void;
  /**
   * Run the tool now and every other time this origin calls it, until the chat
   * is reset or the panel is closed. Absent when the grant would not mean what
   * the button says — including for anything consequential or a chat with attachments.
   */
  allowAlways?: () => void;
  /** Grant this tool on its verified origin across chats and tabs until the panel closes. */
  allowUntilClose?: () => void;
  deny: () => void;
}

export interface PendingToolCheckpoint {
  /** Rounds of tool calls the turn has run so far. */
  roundsUsed: number;
  /** The most rounds the turn may take if the user lets it go on. */
  maxRounds: number;
  /** Let the agent go on, up to `maxRounds`. */
  allow: () => void;
  /** Stop the turn here. */
  deny: () => void;
}

/**
 * An error whose `message` is safe and written to be shown directly to the user
 * in the chat UI, unlike raw backend or browser exceptions.
 */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingError';
  }
}
