/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import type { AttachmentDraft, AttachmentSummary } from '../types/index.js';
import { CloseIcon } from './Icons.js';

export function AttachmentList({
  attachments,
  onRemove,
}: {
  attachments: ReadonlyArray<AttachmentSummary | AttachmentDraft>;
  onRemove?: (id: string) => void;
}) {
  const [previewId, setPreviewId] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const selected = attachments.find((file) => file.id === previewId && file.preview?.url.startsWith('blob:'));
  useEffect(() => {
    if (selected) {
      if (!dialog.current?.open) dialog.current?.showModal();
    } else {
      dialog.current?.close();
    }
  }, [selected]);

  if (attachments.length === 0) return null;
  return (
    <>
    <ul className="attachment-list" aria-label={onRemove ? 'Selected attachments' : 'Message attachments'}>
      {attachments.map((file) => (
        <li key={file.id} className="attachment" data-status={'status' in file ? file.status : 'sent'}>
          {file.preview?.url.startsWith('blob:') && (
            <button type="button" className="attachment__thumbnail" aria-label={`Preview ${file.name}`} onClick={() => setPreviewId(file.id)}>
              <img src={file.preview.url} alt="" width={48} height={48} />
            </button>
          )}
          <div className="attachment__details">
            <span className="attachment__name">{file.name}</span>
            <span className="attachment__status">
              {'status' in file && file.status === 'reading'
                ? 'Reading...'
                : `${Math.max(1, Math.ceil(file.size / 1024))} KiB`}
              {file.preview && ` - ${file.preview.width} x ${file.preview.height} (prepared image)`}
            </span>
            {'status' in file && file.status === 'error' && (
              <span className="attachment__error" role="alert">{file.error}</span>
            )}
          </div>
          {onRemove && (
            <button type="button" className="attachment__remove" aria-label={`Remove ${file.name}`} onClick={() => onRemove(file.id)}>
              <CloseIcon size={16} />
            </button>
          )}
        </li>
      ))}
    </ul>
    <dialog ref={dialog} className="attachment-preview" onClose={() => setPreviewId(null)} aria-label="Attachment image preview">
      {selected?.preview && (
        <>
          <button type="button" className="attachment-preview__close" aria-label="Close image preview" onClick={() => dialog.current?.close()}>
            <CloseIcon />
          </button>
          <p>{selected.name}</p>
          <p className="attachment-notice">This is the processed image that will be sent to the model.</p>
          <img src={selected.preview.url} alt={`Preview of ${selected.name}`} />
        </>
      )}
    </dialog>
    </>
  );
}
