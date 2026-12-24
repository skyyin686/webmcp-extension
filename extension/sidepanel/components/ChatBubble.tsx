/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { TextInput, type TextInputProps } from './TextInput.js';
import { Toolbar, type ToolbarProps } from './Toolbar.js';
import { AttachedTab, type AttachedTabProps } from './AttachedTab.js';
import {
  AllowToolPermissionCard,
  type AllowToolPermissionCardProps,
} from './AllowToolPermissionCard.js';
import { ToolCheckpointCard, type ToolCheckpointCardProps } from './ToolCheckpointCard.js';
import { AttachmentList } from './AttachmentList.js';
import type { ImagePurpose } from '../../../shared/attachments.ts';
import type { AttachmentDraft, PendingSurveyQuestion } from '../types/index.js';

export interface ChatBubbleProps {
  showTab?: boolean;
  tabProps?: AttachedTabProps;
  textProps?: TextInputProps;
  toolbarProps?: ToolbarProps;
  attachments?: AttachmentDraft[];
  onRemoveAttachment?: (id: string) => void;
  onImagePurposeChange?: (id: string, use: ImagePurpose) => void;
  attachmentError?: string | null;
  attachmentNotice?: string;
  surveyQuestion?: PendingSurveyQuestion | null;
  permissionProps?: AllowToolPermissionCardProps | null;
  /** Asks whether the agent may keep using tools, in the same place as a permission prompt. */
  checkpointProps?: ToolCheckpointCardProps | null;
}

function SurveyPhotoPicker({ origin, photos, questions, choose, cancel }: PendingSurveyQuestion) {
  const [choices, setChoices] = useState<Record<string, string>>({});
  return (
    <section className="tool-permission-card" aria-label="Match survey photos">
      <h3 className="tool-permission-card__title">Match the remaining photos</h3>
      <p className="tool-permission-card__subtitle">Choose a question on {origin} for each photo shown, or skip it. No original has been sent.</p>
      {photos.map((file) => (
        <label key={file.id} className="survey-photo-choice">
          {file.preview?.url.startsWith('blob:') && <img src={file.preview.url} alt="" width={48} height={48} />}
          <span>Photo {file.number}: {file.name}</span>
          <select aria-label={`Question for photo ${file.number}: ${file.name}`} value={choices[file.id] ?? ''}
            onChange={(event) => setChoices({ ...choices, [file.id]: event.currentTarget.value })}>
            <option value="" disabled>Choose a question</option>
            {questions.map((q) => <option key={q.path} value={q.path}
              disabled={photos.some((other) => other.id !== file.id && choices[other.id] === q.path)}>
              {q.label} ({q.path})
            </option>)}
            <option value="skip">Skip this photo</option>
          </select>
        </label>
      ))}
      <div className="tool-permission-card__actions">
        <button type="button" className="tool-permission-card__btn" onClick={cancel}>Cancel</button>
        <button type="button" className="tool-permission-card__btn tool-permission-card__btn--allow"
          disabled={photos.some((file) => !choices[file.id])}
          onClick={() => choose(photos.map((file) => choices[file.id] === 'skip' ? null : choices[file.id]))}>Use these matches</button>
      </div>
    </section>
  );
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
  onImagePurposeChange,
  attachmentError,
  attachmentNotice,
  surveyQuestion,
  permissionProps = null,
  checkpointProps = null,
}: ChatBubbleProps) {
  const classNames = ['chat-bubble'];
  if (showTab) classNames.push('chat-bubble--with-tab');
  if (permissionProps || checkpointProps || surveyQuestion) classNames.push('chat-bubble--permission');

  return (
    <div className={classNames.join(' ')}>
      {showTab && tabProps && <AttachedTab {...tabProps} />}
      {permissionProps ? (
        <AllowToolPermissionCard {...permissionProps} />
      ) : checkpointProps ? (
        <ToolCheckpointCard {...checkpointProps} />
      ) : surveyQuestion ? (
        <SurveyPhotoPicker key={surveyQuestion.photos.map((file) => file.id).join(':')} {...surveyQuestion} />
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
          <AttachmentList attachments={attachments} onRemove={onRemoveAttachment} onImagePurposeChange={onImagePurposeChange} />
          {attachmentError && <p className="attachment__error" role="alert">{attachmentError}</p>}
          <TextInput {...textProps} />
          {attachmentNotice && <p className="attachment-notice">{attachmentNotice}</p>}
          <Toolbar {...toolbarProps} />
        </div>
      )}
    </div>
  );
}
