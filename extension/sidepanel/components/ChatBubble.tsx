/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { TextInput, type TextInputProps } from './TextInput.js';
import { Toolbar, type ToolbarProps } from './Toolbar.js';
import { AttachedTab, type AttachedTabProps } from './AttachedTab.js';
import {
  AllowToolPermissionCard,
  type AllowToolPermissionCardProps,
} from './AllowToolPermissionCard.js';
import { ToolCheckpointCard, type ToolCheckpointCardProps } from './ToolCheckpointCard.js';
import { AttachmentList } from './AttachmentList.js';
import { ImageChoiceCard, type ImageChoiceProps } from './ImageChoiceCard.js';
import type { AttachmentDraft, PendingSurveyQuestion } from '../types/index.js';

export interface ChatBubbleProps {
  showTab?: boolean;
  tabProps?: AttachedTabProps;
  textProps?: TextInputProps;
  toolbarProps?: ToolbarProps;
  attachments?: AttachmentDraft[];
  onRemoveAttachment?: (id: string) => void;
  attachmentError?: string | null;
  attachmentNotice?: string;
  imageChoice?: ImageChoiceProps;
  surveyQuestion?: PendingSurveyQuestion | null;
  permissionProps?: AllowToolPermissionCardProps | null;
  /** Asks whether the agent may keep using tools, in the same place as a permission prompt. */
  checkpointProps?: ToolCheckpointCardProps | null;
}

/**
 * ChatBubble Component
 * Main prompt composition container featuring the attached active tab bar and input toolbar,
 * or a prompt when the agent waits on the user: a tool permission when sensitive actions
 * require confirmation, or whether to keep using tools.
 */
export function ChatBubble({
  showTab = false,
  tabProps,
  textProps = {},
  toolbarProps = {},
  attachments = [],
  onRemoveAttachment,
  attachmentError,
  attachmentNotice,
  imageChoice,
  surveyQuestion,
  permissionProps = null,
  checkpointProps = null,
}: ChatBubbleProps) {
  const classNames = ['chat-bubble'];
  if (showTab) classNames.push('chat-bubble--with-tab');
  if (permissionProps || checkpointProps || imageChoice || surveyQuestion) classNames.push('chat-bubble--permission');

  return (
    <div className={classNames.join(' ')}>
      {showTab && tabProps && <AttachedTab {...tabProps} />}
      {permissionProps ? (
        <AllowToolPermissionCard {...permissionProps} />
      ) : checkpointProps ? (
        <ToolCheckpointCard {...checkpointProps} />
      ) : imageChoice ? (
        <ImageChoiceCard key={imageChoice.question.key} {...imageChoice} />
      ) : surveyQuestion ? (
        <section className="tool-permission-card" aria-label="Choose a survey photo question">
          <h3 className="tool-permission-card__title">Choose the photo question</h3>
          <p className="tool-permission-card__subtitle">The photo is still selected. Choose a field on {surveyQuestion.origin}. No image has been sent.</p>
          {surveyQuestion.questions.map(({ label, path }) => (
            <button key={path} type="button" className="tool-permission-card__btn tool-permission-card__btn--question"
              onClick={() => surveyQuestion.choose(path)}>{label} ({path})</button>
          ))}
          <button type="button" className="tool-permission-card__btn" onClick={surveyQuestion.cancel}>Cancel</button>
        </section>
      ) : (
        <div
          className="chat-bubble__input-field"
          onPaste={(event) => {
            const images = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith('image/'));
            if (images.length === 0 || !toolbarProps.onAttachFiles) return;
            if (!event.clipboardData.getData('text/plain')) event.preventDefault();
            toolbarProps.onAttachFiles(images);
          }}
        >
          <AttachmentList attachments={attachments} onRemove={onRemoveAttachment} />
          {attachmentError && <p className="attachment__error" role="alert">{attachmentError}</p>}
          <TextInput {...textProps} />
          {attachmentNotice && <p className="attachment-notice">{attachmentNotice}</p>}
          <Toolbar {...toolbarProps} />
        </div>
      )}
    </div>
  );
}
