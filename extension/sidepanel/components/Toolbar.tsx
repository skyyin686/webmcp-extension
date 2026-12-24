/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef } from 'react';
import { ButtonUI, type ButtonVariant } from './ButtonUI.js';
import { AttachFileIcon, SettingsIcon } from './Icons.js';
import { ATTACHMENT_ACCEPT, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_TEXT_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES } from '../../../shared/attachments.ts';

export interface ToolbarProps {
  actionVariant?: ButtonVariant;
  onActionClick?: () => void;
  onSettingsClick?: () => void;
  onAttachFiles?: (files: File[]) => void;
  attachmentsDisabled?: boolean;
  actionDisabled?: boolean;
}

/**
 * Toolbar Component
 * Toolbar footer inside the prompt composer.
 */
export function Toolbar({
  actionVariant = 'live',
  onActionClick,
  onSettingsClick,
  onAttachFiles,
  attachmentsDisabled = false,
  actionDisabled = false,
}: ToolbarProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  return (
    <div className="toolbar">
      {onAttachFiles && (
        <>
          <input
            ref={fileInput}
            type="file"
            accept={ATTACHMENT_ACCEPT}
            multiple
            hidden
            disabled={attachmentsDisabled}
            aria-label="Choose attachments"
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              if (files.length > 0) onAttachFiles(files);
            }}
          />
          <button
            type="button"
            className="toolbar__settings-btn"
            aria-label="Attach files"
            title={`Up to ${MAX_ATTACHMENTS} files per message. Choose static PNG, JPEG or WebP images (10 MiB per original) and up to ${MAX_TEXT_ATTACHMENTS} UTF-8 text files (${MAX_ATTACHMENT_BYTES / 1024} KiB each, ${MAX_TOTAL_ATTACHMENT_BYTES / 1024} KiB total). Reading images needs a vision model. Submitting originals needs a compatible page tool.`}
            disabled={attachmentsDisabled}
            onClick={() => fileInput.current?.click()}
          >
            <AttachFileIcon size={20} />
          </button>
        </>
      )}
      {onSettingsClick && (
        <button
          type="button"
          className="toolbar__settings-btn"
          onClick={onSettingsClick}
          aria-label="Settings"
          title="Settings"
        >
          <SettingsIcon size={20} color="var(--color-on-surface-variant)" />
        </button>
      )}
      <ButtonUI
        variant={actionVariant}
        onClick={onActionClick}
        disabled={actionDisabled}
      />
    </div>
  );
}
