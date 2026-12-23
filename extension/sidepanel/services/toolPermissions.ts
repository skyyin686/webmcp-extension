/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Remembers which tools the user has allowed to run without being asked again.
 *
 * Chat grants belong to one tool, origin and tab's chat. Panel grants belong
 * to a verified tool origin and name across tabs and chat resets. Both live
 * only in memory and are forgotten when this side panel closes.
 */

/** Keys of the tools allowed for the rest of the session. */
const grants = new Set<string>();
const panelGrants = new Map<string, Set<string>>();

/**
 * Builds the key for a grant. `JSON.stringify` keeps the parts apart
 * whatever characters a tool name holds, which a plain separator would not:
 * without it, `('https://a', 'b|c')` and `('https://a|b', 'c')` would collide.
 */
function toolPermissionKey(origin: string, toolName: string, tabId: number): string {
  return JSON.stringify([origin, toolName, tabId]);
}

/**
 * Whether the tool may run on this origin in this tab without asking.
 *
 * An empty origin is never granted: a grant that is not tied to a site could
 * be used by any site, so those calls keep prompting.
 */
export function isToolAllowedForSession(origin: string, toolName: string, tabId: number): boolean {
  if (!origin || !toolName) return false;
  return grants.has(toolPermissionKey(origin, toolName, tabId));
}

/**
 * Lets the tool run on this origin in this tab for the rest of the session.
 * Returns whether the grant was recorded, which it is not without an origin.
 */
export function allowToolForSession(origin: string, toolName: string, tabId: number): boolean {
  if (!origin || !toolName) return false;
  grants.add(toolPermissionKey(origin, toolName, tabId));
  return true;
}

/** Takes back every grant, or only the grants of `tabId` when its chat is reset or closed. */
export function clearSessionToolPermissions(tabId?: number): void {
  if (tabId === undefined) {
    grants.clear();
    return;
  }
  for (const key of [...grants]) {
    const [, , grantTabId] = JSON.parse(key) as [string, string, number];
    if (grantTabId === tabId) grants.delete(key);
  }
}

export function clearPanelToolPermissions(): void {
  panelGrants.clear();
}

/** A matching name still needs its receiving document's origin checked before use. */
export function hasPanelToolPermission(toolName: string): boolean {
  return panelGrants.has(toolName);
}

export function isToolAllowedForPanel(origin: string, toolName: string): boolean {
  return Boolean(origin && toolName && panelGrants.get(toolName)?.has(origin));
}

/** Everything the permission rules need to know about one pending tool call. */
export interface ToolPermissionQuery {
  /** The user's "sensitive action alerts" setting. */
  sensitiveActionAlerts?: boolean;
  /** The receiving origin when verified, otherwise the top frame's origin. */
  origin: string;
  /** Only set after resolving the receiving document through Chrome. */
  verifiedOrigin?: string;
  toolName: string;
  /** The tab whose chat session owns the grant. */
  tabId: number;
  readOnlyHint?: boolean;
  /**
   * The page's `consequentialHint`: this call may do something that cannot be
   * undone. Confirmation for these is mandatory and cannot be switched off.
   */
  consequentialHint?: boolean;
  /** File chats additionally confirm calls with arguments, unless explicitly granted for the panel. */
  attachmentChat?: boolean;
  inputArgs?: unknown;
  /** The frame that owns the tool. 0 is the top frame. */
  toolFrameId?: number;
}

/**
 * Whether a session grant is allowed to apply to this call at all.
 *
 * These conditions keep a grant from meaning something other than what the
 * user was shown:
 *
 * - **There is an origin.** Nothing to scope the grant to otherwise.
 * - **The tool is in the top frame.** `origin` describes the top frame only,
 *   so it says nothing about a tool inside a cross-origin iframe. Keying those
 *   on it would let a grant for the page's own tool authorise a same-named tool
 *   belonging to an embedded third party.
 * - **It is not consequential.** An action that may be irreversible is worth a
 *   decision every single time; there is no "and don't ask again" for those.
 * - **The chat has no attachments.** Each call may disclose different file data.
 *
 * The same test decides whether to offer the choice and whether to honour it,
 * so a grant can never be honoured where it would not have been offered.
 */
export function isGrantEligible({
  origin,
  toolName,
  toolFrameId = 0,
  consequentialHint,
  attachmentChat,
}: ToolPermissionQuery): boolean {
  if (consequentialHint === true || attachmentChat === true) return false;
  return Boolean(origin) && Boolean(toolName) && toolFrameId === 0;
}

export function isPanelGrantEligible(query: ToolPermissionQuery): boolean {
  return query.consequentialHint !== true && Boolean(query.verifiedOrigin) && Boolean(query.toolName);
}

/**
 * Whether this call has to be put to the user. The single source of truth for
 * the prompt, so the rule can be tested directly rather than mirrored.
 */
export function needsToolPermission(query: ToolPermissionQuery): boolean {
  // Checked before anything else, so that neither the alerts setting, a
  // read-only claim, nor a standing grant can bypass consent for irreversible
  // actions. Panel grants never cover those, even if the tool's hints change.
  if (query.consequentialHint === true) return true;
  if (query.verifiedOrigin && isPanelGrantEligible(query) && isToolAllowedForPanel(query.verifiedOrigin, query.toolName)) return false;
  if (query.attachmentChat === true) {
    const args = query.inputArgs;
    const emptyArgs = args !== null && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0;
    return !(query.readOnlyHint === true && emptyArgs);
  }
  if (!query.sensitiveActionAlerts) return false;
  // Anything but an explicit read-only hint is treated as changing something.
  if (query.readOnlyHint === true) return false;
  return !(isGrantEligible(query) && isToolAllowedForSession(query.origin, query.toolName, query.tabId));
}

/** What the user chose when asked to let a tool run. */
export type ToolPermissionDecision = 'allow' | 'allowAlways' | 'allowUntilClose' | 'deny';

/**
 * Records whatever standing permission the decision earns, and reports whether
 * the call may now run. Kept here rather than in the hook so that "only
 * explicit grant choices grant, and only where eligible" is covered by a
 * test instead of resting on two lines of untested wiring.
 */
export function applyToolPermissionDecision(
  decision: ToolPermissionDecision,
  query: ToolPermissionQuery
): boolean {
  if (decision === 'deny') return false;
  // A plain `allow` runs the tool once and is deliberately not remembered.
  if (decision === 'allowAlways' && isGrantEligible(query)) {
    allowToolForSession(query.origin, query.toolName, query.tabId);
  }
  if (decision === 'allowUntilClose' && isPanelGrantEligible(query) && query.verifiedOrigin) {
    const origins = panelGrants.get(query.toolName) ?? new Set<string>();
    origins.add(query.verifiedOrigin);
    panelGrants.set(query.toolName, origins);
  }
  return true;
}

/**
 * The origin of a page URL, or an empty string when it has none — a `chrome://`
 * page, a new tab, or anything else that cannot be parsed.
 */
export function originOfUrl(url?: string | null): string {
  if (!url) return '';
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}
