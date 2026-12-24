/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { MAX_ATTACHMENTS, type ImagePurpose } from '../../../shared/attachments.ts';
import type { ImageChoice, ImageQuestion } from '../types/index.js';

export interface ImageChoiceProps {
  question: ImageQuestion;
  onChoose: (key: string, choice: ImageChoice) => void;
  onCancel: () => void;
}

export function ImageChoiceCard({ question, onChoose, onCancel }: ImageChoiceProps) {
  const [mode, setMode] = useState<ImagePurpose | undefined>(question.suggestedMode);
  const [ids, setIds] = useState(question.ids);
  const [readIds, setReadIds] = useState(question.ids);
  const valid = mode && ids.length > 0 && (mode !== 'both' || (readIds.length > 0 && new Set([...ids, ...readIds]).size <= MAX_ATTACHMENTS));
  const picker = (legend: string, selected: string[], set: (ids: string[]) => void) => (
    <fieldset>
      <legend>{legend}</legend>
      {question.images.map((file, index) => (
        <label key={file.id}>
          <input type="checkbox" checked={selected.includes(file.id)} disabled={!selected.includes(file.id) && selected.length >= MAX_ATTACHMENTS}
            onChange={(event) => set(event.currentTarget.checked ? [...selected, file.id] : selected.filter((id) => id !== file.id))} />
          {file.preview?.url.startsWith('blob:') && <img src={file.preview.url} alt="" width={36} height={36} />}
          {`Image ${index + 1}: ${file.name}${selected.includes(file.id) ? ` (selection ${selected.indexOf(file.id) + 1})` : ''}`}
        </label>
      ))}
    </fieldset>
  );
  return (
    <section className="tool-permission-card image-choice" aria-label="Choose how to use the images">
      <p className="tool-permission-card__title">How should this request use the images?</p>
      <p className="tool-permission-card__subtitle">Nothing has been sent for this request.</p>
      <fieldset>
        <legend>Image use</legend>
        {([
          ['read', 'Read image contents with the model. Do not send the file to a tool.'],
          ['submit', 'Submit the original to a website tool. Give the model only the name and ID.'],
          ['both', 'Read the image with the model and submit the original to a website tool.'],
        ] as const).map(([value, label]) => (
          <label key={value}><input type="radio" name="image-purpose" value={value} checked={mode === value} onChange={() => setMode(value)} /> {label}</label>
        ))}
      </fieldset>
      {mode === 'both' && picker('Images for the model to read', readIds, setReadIds)}
      {picker(mode === 'submit' || mode === 'both' ? 'Originals for the website, in delivery order' : 'Choose the images', ids, setIds)}
      <div className="tool-permission-card__actions">
        <button type="button" className="tool-permission-card__btn" onClick={onCancel}>Cancel</button>
        <button type="button" className="tool-permission-card__btn" disabled={!valid}
          onClick={() => { if (mode && valid) onChoose(question.key, { mode, ids, ...(mode === 'both' && { readIds }) }); }}>Continue</button>
      </div>
    </section>
  );
}
