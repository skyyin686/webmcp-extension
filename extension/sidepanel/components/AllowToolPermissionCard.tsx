/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { ShieldIcon, SymbolIcon } from './Icons.js';
import type { AttachmentToolConsent } from '../types/index.js';

export interface AllowToolPermissionCardProps {
  toolName: string;
  formImageCount?: number;
  toolDescription?: string;
  /**
   * The origin the tool belongs to, such as `https://example.com`. Shown on the
   * always-allow button so it is clear how far the permission reaches.
   */
  origin?: string;
  /**
   * The page marked this tool `consequentialHint`: running it may do something
   * that may be irreversible. Shows a warning and withholds the session-grant
   * button however the caller was configured.
   */
  consequential?: boolean;
  attachmentConsent?: AttachmentToolConsent;
  onAllow: () => void;
  /**
   * Allow this tool for the rest of the session. The button is left out when
   * this is missing, which is the case for a page with no origin to remember.
   */
  onAlwaysAllow?: () => void;
  onAllowUntilClose?: () => void;
  onDeny: () => void;
}

/**
 * Turns an origin into what the button says, dropping the scheme and any
 * default port so `https://example.com` reads as `example.com`.
 */
function labelForOrigin(origin?: string): string {
  if (!origin) return '';
  try {
    const { host } = new URL(origin);
    return host;
  } catch {
    return origin;
  }
}

/**
 * AllowToolPermissionCard Component
 * Displays user prompt before executing a non-readonly tool, allowing or denying the action.
 *
 * A `consequential` tool gets a louder variant of the same card: the action may
 * not be reversible, so it is always confirmed and never remembered.
 */
export function AllowToolPermissionCard({
  toolName,
  formImageCount,
  toolDescription,
  origin,
  consequential: declaredConsequential = false,
  attachmentConsent,
  onAllow,
  onAlwaysAllow,
  onAllowUntilClose,
  onDeny,
}: AllowToolPermissionCardProps) {
  const siteLabel = labelForOrigin(origin);
  const replacement = attachmentConsent?.replacement;
  const consequential = declaredConsequential || Boolean(replacement);
  // "Always" would promise more than this does. The grant lasts until the chat
  // is reset or the panel closes, and that has to be on the button itself: a
  // `title` is not read out by a screen reader that already has a label, and
  // never appears on touch.
  const alwaysAllowLabel = siteLabel ? `Allow on ${siteLabel} for this chat` : 'Allow for this chat';

  // The card also withholds standing grants if a caller accidentally offers one.
  const showAlwaysAllow = Boolean(onAlwaysAllow) && !consequential && !attachmentConsent && !formImageCount;
  const showPanelGrant = Boolean(onAllowUntilClose && origin) && !consequential && !formImageCount;

  const classNames = ['tool-permission-card'];
  if (consequential) classNames.push('tool-permission-card--consequential');

  return (
    <div
      className={classNames.join(' ')}
      role="alertdialog"
      aria-labelledby="permission-title"
      aria-describedby={[
        consequential ? 'permission-warning' : 'permission-details',
        ...(attachmentConsent ? ['permission-attachment-warning'] : []),
      ].join(' ')}
    >
      {/* Header section with Shield Icon and Titles */}
      <div className="tool-permission-card__header">
        <div className="tool-permission-card__icon-wrapper">
          {consequential ? (
            <SymbolIcon name="warning" size={24} fill={1} color="var(--color-error)" />
          ) : (
            <ShieldIcon size={24} color="var(--color-blue-title)" />
          )}
        </div>
        <div className="tool-permission-card__title-group">
          <h3 id="permission-title" className="tool-permission-card__title">
            {formImageCount ? 'Share the form illustrations with the model?' : replacement ? 'Replace all existing photos?' : consequential ? 'This action may be irreversible' : attachmentConsent ? 'Allow this tool call?' : 'Allow tool actions'}
          </h3>
          <p className="tool-permission-card__subtitle">
            {formImageCount ? `Send the form text and all ${formImageCount} author-provided image(s) from ${origin} to the configured server model. No images have been sent yet.` : consequential || attachmentConsent
              ? 'Check the details before you continue.'
              : 'Let this tool complete task for you'}
          </p>
        </div>
      </div>

      {/* Tool details box (1 tool display) */}
      <div id="permission-details" className="tool-permission-card__box">
        <div className="tool-permission-card__tool-name-container">
          <span className="tool-permission-card__tool-name">{toolName}</span>
        </div>
        <div className="tool-permission-card__tool-desc-container">
          <span className="tool-permission-card__tool-desc">
            {toolDescription || 'No description provided for this tool.'}
          </span>
        </div>
      </div>

      {attachmentConsent && (
        <>
          <p id="permission-attachment-warning" className="tool-permission-card__warning">
            {replacement ? 'The page has not changed this question. Your approval applies only to this replacement.' :
              'This chat contains files. Allowing this call sends the parameters below to the target website. Review the data before continuing.'}
          </p>
          <div className="tool-permission-card__call-details">
            <p className="tool-permission-card__target">
              <strong>Target website</strong>
              <span dir="ltr">{attachmentConsent.origin}</span>
            </p>
            {replacement ? (
              <div className="tool-permission-card__target">
                <strong>Existing files to remove ({replacement.currentFiles.length})</strong>
                <ul>{replacement.currentFiles.map((name, index) => <li key={index}><bdi>{name}</bdi></li>)}</ul>
                <strong>Replacement file: <bdi>{replacement.proposedFile}</bdi></strong>
                <span>Confirmation expires at <time dateTime={new Date(replacement.expiresAt).toISOString()}>{new Date(replacement.expiresAt).toLocaleTimeString()}</time>.</span>
              </div>
            ) : (
              <>
                <strong id="permission-parameters-label">Parameters to send</strong>
                <pre className="tool-permission-card__parameters" tabIndex={0} dir="ltr" aria-labelledby="permission-parameters-label">
                  {attachmentConsent.argumentsJson}
                </pre>
              </>
            )}
            {attachmentConsent.originals && (
              <div className="original-image-consent">
                <strong>{replacement ? 'Photo question and new original' : 'Original files to send'}</strong>
                <p>These fields receive the original bytes, not the preview. Original files can contain GPS location and other metadata.</p>
                {attachmentConsent.originals.map((file) => (
                  <div key={file.field}>
                    {file.previewUrl?.startsWith('blob:') && <img src={file.previewUrl} alt={`Preview of ${file.name}`} width={48} height={48} />}
                    <span>{file.field}: {file.name} ({file.size.toLocaleString()} bytes)</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {consequential && (
        <p id="permission-warning" className="tool-permission-card__warning">
          {replacement ? 'This replaces all photos in this question. It does not append a photo. If the new file fails to process, the old files may already be removed.' :
            `${siteLabel ? `${siteLabel} says this` : 'This'} action may not be possible to reverse (such as a payment, order, message, or deletion). You will always be asked to confirm, even if alerts are turned off.`}
        </p>
      )}

      {/* Action Buttons */}
      <div className="tool-permission-card__actions">
        <button
          type="button"
          className="tool-permission-card__btn tool-permission-card__btn--deny"
          onClick={onDeny}
        >
          {replacement ? 'Keep existing photos' : consequential ? 'Cancel' : 'Don’t allow'}
        </button>
        <button
          type="button"
          className="tool-permission-card__btn tool-permission-card__btn--allow"
          onClick={onAllow}
        >
          {formImageCount ? 'Send this batch' : replacement ? 'Replace all photos' : attachmentConsent ? 'Allow once' : 'Allow'}
        </button>
      </div>

      {showAlwaysAllow && (
        <button
          type="button"
          className="tool-permission-card__btn tool-permission-card__btn--always"
          onClick={onAlwaysAllow}
          title={`Allow ${toolName}${siteLabel ? ` on ${siteLabel}` : ''} without asking again in this chat`}
        >
          {alwaysAllowLabel}
        </button>
      )}
      {showPanelGrant && (
        <>
          <button
            type="button"
            className="tool-permission-card__btn tool-permission-card__btn--until-close"
            onClick={onAllowUntilClose}
            aria-describedby="permission-panel-grant-note"
          >
            Allow and don’t ask again until panel closes
          </button>
          <p id="permission-panel-grant-note" className="tool-permission-card__grant-note">
            Only {toolName} on {origin}. Applies across tabs and new chats, including future
            parameters that may contain entire original files and their location metadata. Closing this side panel clears this choice.
            Irreversible actions still need confirmation.
          </p>
        </>
      )}
    </div>
  );
}
