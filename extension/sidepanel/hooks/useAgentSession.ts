/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import { formatErrorMessage } from '../services/backendBridge.js';
import { readAttachment, visionAttachment } from '../services/attachments.js';
import {
  checkSurveyWriteInput, isSurveyReader, matchSurveyPhotos, namedPhotoQuestion, pinnedSurveyOptions, pinSurveyRead, prepareSurveyPhotos,
  reviewAfterSurveyWrite, surveyMatchingMessage, surveyMatchingTool,
  surveyPhotoConsent, surveyReceiptText, surveyToolPairs,
  verifySurveyDocument, writeSurveyPhoto, type SurveyDocument, type SurveyPhotoPlan, type SurveyReceipt,
} from '../services/survey123ImageAdapter.js';
import { parseSurveyDeployments } from '../../../shared/survey123Deployments.ts';
import { bindOriginalImages, consentOriginals, describeImageArguments, imageToolContract, materializeOriginalImages } from '../services/imageToolArguments.js';
import {
  AttachmentValidationError, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_ORIGINAL_BYTES,
  MAX_PANEL_ORIGINAL_BYTES, ON_DEVICE_IMAGE_NOTICE, validateAttachmentFile, validateAttachmentSelection,
  type Attachment, type ImagePurpose, type ImageSubmission,
} from '../../../shared/attachments.ts';
import { endChat, getSpotlighting, sendChatTurn } from '../services/chatBridge.js';
import { executeTabTool, getChrome, getTabInfo, getToolExecutionTarget, requestTabTools, ToolError, type ToolExecutionTarget } from '../services/extensionBridge.js';
import { tabSessions } from '../services/tabSessionStore.js';
import { buildToolDecls, decodeToolName } from '../services/toolEncoder.js';
import {
  applyToolPermissionDecision,
  clearPanelToolPermissions,
  clearSessionToolPermissions,
  hasPanelToolPermission,
  isGrantEligible,
  isPanelGrantEligible,
  needsToolPermission,
  originOfUrl,
  type ToolPermissionDecision,
  type ToolPermissionQuery,
} from '../services/toolPermissions.js';
import {
  applySpotlighting,
  applyTokenLimit,
  checkOutputSchema,
  FormReadError, splitFormIllustrations,
  waitForToolsToSettle,
} from '../services/toolResults.js';
import { DEFAULT_TOOL_ROUND_LIMITS, ToolRoundLimitError, type ToolRoundLimits } from '../services/toolRoundLimits.js';
import {
  type ActivityEntry,
  type AttachmentDraft,
  type AttachmentSummary,
  type AttachmentToolConsent,
  type ChatMessage,
  type ChatTurnRequest,
  type ChatTurnResponse,
  type PendingToolCheckpoint,
  type PendingToolPermission,
  type PendingSurveyQuestion,
  type ToolDeclaration,
  UserFacingError,
  type WebMCPTool,
} from '../types/index.js';

export interface UseAgentSessionOptions {
  sensitiveActionAlerts?: boolean;
  /** Run the model on the device through the Prompt API instead of the server. */
  onDeviceModel?: boolean;
  /**
   * The origin of the page the tools belong to, such as `https://example.com`.
   * Permission granted for the rest of the session is remembered against it,
   * so the same tool name on another site still has to be allowed there.
   */
  origin?: string;
  /**
   * When a request asks once before using more tools, and the most it may use.
   * Defaults to `DEFAULT_TOOL_ROUND_LIMITS`. The on-device model always stops
   * at the default `max`, so a higher `max` only holds on the server.
   */
  toolRoundLimits?: ToolRoundLimits;
}

export interface UseAgentSessionReturn {
  userPrompt: string;
  setUserPrompt: Dispatch<SetStateAction<string>>;
  attachments: AttachmentDraft[];
  attachmentError: string | null;
  attachmentChat: boolean;
  setImagePurpose: (id: string, use: ImagePurpose) => void;
  handleReuseImage: (id: string) => void;
  handleAddAttachments: (files: File[]) => Promise<void>;
  handleRemoveAttachment: (id: string) => void;
  messages: ChatMessage[];
  /** The reply being written right now, until it becomes one of `messages`. */
  streamingText: string;
  busy: boolean;
  /** Set while any tab is mid-turn, including tabs that are not in front. */
  anyBusy: boolean;
  activityLog: ActivityEntry[];
  pendingPermission: PendingToolPermission | null;
  pendingSurveyQuestion: PendingSurveyQuestion | null;
  /** Set while the agent waits for the user to let it keep using tools. */
  pendingCheckpoint: PendingToolCheckpoint | null;
  handleSendPrompt: () => Promise<void>;
  handleStop: () => void;
  handleReset: () => void;
}

let nextId = Date.now();
const generateId = (): number => ++nextId;

/**
 * Transfers pending activity to the conversation, even without model text.
 * Each transfer appends a message so activity stays after any earlier text.
 * Logs are drained so stopping or finishing again cannot duplicate them.
 */
function persistTurnOutput(tabId: number, text: string, onDevice: boolean): void {
  const internals = tabSessions.getInternals(tabId);
  const logs = internals.turnLogs;
  const reply = text.trim();
  if (!reply && logs.length === 0) return;

  internals.turnLogs = [];
  const message: ChatMessage = {
    id: generateId(),
    role: 'ai',
    text: reply,
    activityLogs: logs,
    onDevice,
  };
  tabSessions.update(tabId, (previous) => ({ messages: [...previous.messages, message] }));
}

/**
 * A read-only view of the tools of whichever tab a turn is working with, in
 * the shape `waitForToolsToSettle` takes. It reads through to the store on
 * every access, so a turn sees the latest report for its page rather than a
 * list captured when it started — and follows the page if a tool opens one in
 * a new tab.
 */
function toolsViewFor(getTabId: () => number): { readonly current: WebMCPTool[] } {
  return {
    get current(): WebMCPTool[] {
      return tabSessions.getState(getTabId()).tools;
    },
  };
}

/** One entry of the `toolResponses` a turn sends back to the model. */
type ToolResponse = NonNullable<ChatTurnRequest['toolResponses']>[number];

function toolResponse(
  call: { id?: string; name: string },
  response: ToolResponse['functionResponse']['response']
): ToolResponse {
  return { functionResponse: { id: call.id, name: call.name, response } };
}

/**
 * Shows a prompt and waits for the user's answer. Every prompt the agent waits
 * on goes through here, so they all behave the same: `show` files it under the
 * turn's tab and hands each choice its own callback, answering clears it with
 * `hide`, and stopping the turn clears it and counts as `answerOnStop`.
 */
function waitForAnswer<T>(
  signal: AbortSignal,
  answerOnStop: T,
  show: (answer: (value: T) => () => void) => void,
  hide: () => void
): Promise<T> {
  return new Promise<T>((resolve) => {
    if (signal.aborted) {
      resolve(answerOnStop);
      return;
    }
    let answered = false;
    const onAbort = () => {
      answered = true;
      hide();
      resolve(answerOnStop);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    show((value) => () => {
      if (answered) return;
      answered = true;
      signal.removeEventListener('abort', onAbort);
      hide();
      resolve(value);
    });
  });
}

/**
 * Shows a permission prompt under `tabId` and waits for the user's answer.
 * Stopping the turn clears the prompt and counts as a denial.
 */
function askToolPermission(
  tabId: number,
  signal: AbortSignal,
  prompt: Omit<PendingToolPermission, 'allow' | 'allowAlways' | 'allowUntilClose' | 'deny'> & {
    canAllowAlways: boolean;
    canAllowUntilClose: boolean;
  }
): Promise<ToolPermissionDecision> {
  const { canAllowAlways, canAllowUntilClose, ...details } = prompt;
  return waitForAnswer<ToolPermissionDecision>(
    signal,
    'deny',
    (settle) =>
      // Filed under this turn's tab, so it is only on screen while that tab is
      // in front.
      tabSessions.update(tabId, {
        pendingPermission: {
          ...details,
          allow: settle('allow'),
          // Only offered where the grant would mean what the button says: a
          // known tool, in the top frame, of a page with an origin, and never
          // for something that may be irreversible or disclose file contents.
          allowAlways: canAllowAlways ? settle('allowAlways') : undefined,
          allowUntilClose: canAllowUntilClose ? settle('allowUntilClose') : undefined,
          deny: settle('deny'),
        },
      }),
    () => tabSessions.update(tabId, { pendingPermission: null })
  );
}

function decideTool(query: ToolPermissionQuery, tool: WebMCPTool, signal: AbortSignal, details?: AttachmentToolConsent) {
  if (!needsToolPermission(query)) return undefined;
  return askToolPermission(query.tabId, signal, {
    toolName: tool.name, toolDescription: tool.description, origin: query.origin || undefined,
    consequential: tool.consequentialHint === true, attachmentConsent: details,
    canAllowAlways: isGrantEligible(query), canAllowUntilClose: isPanelGrantEligible(query),
  });
}

type SurveyWriteStage = 'initial' | 'preview' | 'replacement';

async function requestSurveyWrite(
  plan: SurveyPhotoPlan, sensitiveActionAlerts: boolean, signal: AbortSignal,
  onStage: (stage: SurveyWriteStage) => void,
): Promise<SurveyReceipt | 'denied'> {
  await verifySurveyDocument(plan, signal);
  const query: ToolPermissionQuery = {
    origin: plan.target.origin, verifiedOrigin: plan.target.origin, toolFrameId: plan.frameId,
    tabId: plan.tabId, toolName: plan.writer.name, attachmentChat: true, sensitiveActionAlerts,
    readOnlyHint: plan.writer.readOnlyHint, consequentialHint: plan.writer.consequentialHint,
    inputArgs: { attachmentId: plan.file.id, path: plan.path },
  };
  const consent = surveyPhotoConsent(plan);
  const decision = await decideTool(query, plan.writer, signal, consent);
  signal.throwIfAborted();
  if (decision === 'deny') return 'denied';
  return writeSurveyPhoto(plan, signal, (stage) => {
    if (stage === 'initial' && decision) applyToolPermissionDecision(decision, query);
    onStage(stage);
  }, async (replacement) => {
    onStage('preview');
    await verifySurveyDocument(plan, signal);
    const remaining = replacement.expiresAt - Date.now();
    if (remaining <= 0) return false;
    const untilExpiry = remaining <= 2_147_483_647 ? AbortSignal.any([signal, AbortSignal.timeout(remaining)]) : signal;
    // Always ask for this specific replacement, even with a panel grant for the first write.
    return await askToolPermission(plan.tabId, untilExpiry, {
      toolName: plan.writer.name, origin: plan.target.origin, consequential: true,
      attachmentConsent: { ...consent, replacement }, canAllowAlways: false, canAllowUntilClose: false,
    }) === 'allow';
  });
}

/**
 * Asks under `tabId` whether the agent may keep using tools, and waits for the
 * answer: true to go on. It works like a permission prompt, in the same place,
 * and stopping the turn clears it and counts as a no.
 */
function askToContinue(
  tabId: number,
  signal: AbortSignal,
  details: Omit<PendingToolCheckpoint, 'allow' | 'deny'>
): Promise<boolean> {
  return waitForAnswer<boolean>(
    signal,
    false,
    (settle) =>
      tabSessions.update(tabId, {
        pendingCheckpoint: { ...details, allow: settle(true), deny: settle(false) },
      }),
    () => tabSessions.update(tabId, { pendingCheckpoint: null })
  );
}

/**
 * The agent conversation for one tab.
 *
 * The side panel is shared by every tab in a window, so the conversation is
 * kept per tab and the panel shows the one belonging to the tab in front.
 * Switching tabs puts away that tab's messages, its progress and — the point
 * of all this — its permission prompt, instead of leaving them over a page
 * that never asked for anything. A turn that was already running keeps going
 * in the background and writes to its own tab.
 */
export function useAgentSession(
  activeTabId: number | null,
  options?: UseAgentSessionOptions
): UseAgentSessionReturn {
  // The third argument is the snapshot for a render outside a browser, which
  // is the same one: the store is plain state, not anything the DOM holds.
  const readSession = () => tabSessions.getState(activeTabId);
  const session = useSyncExternalStore(tabSessions.subscribe, readSession, readSession);
  const anyBusy = useSyncExternalStore(tabSessions.subscribe, tabSessions.isAnyBusy, tabSessions.isAnyBusy);

  // Settings sync refs
  const sensitiveActionAlertsRef = useRef<boolean>(options?.sensitiveActionAlerts ?? true);
  useEffect(() => {
    sensitiveActionAlertsRef.current = options?.sensitiveActionAlerts ?? true;
  }, [options?.sensitiveActionAlerts]);

  const onDeviceModelRef = useRef<boolean>(options?.onDeviceModel ?? false);
  useEffect(() => {
    const next = options?.onDeviceModel ?? false;
    // Switching backends starts a new conversation: neither one can carry on
    // where the other left off. That holds for every tab, not just the one in
    // front, since they all move to the new backend together.
    if (onDeviceModelRef.current !== next) {
      // Each chat is ended on the backend that was holding it.
      for (const tabId of tabSessions.tabIds()) {
        tabSessions.resetChat(tabId, { onDevice: onDeviceModelRef.current });
      }
    }
    onDeviceModelRef.current = next;
  }, [options?.onDeviceModel]);

  // Read when a tool is about to run rather than when the turn started, so a
  // call that follows a navigation is judged against the page it lands on.
  const originRef = useRef<string>(options?.origin ?? '');
  useEffect(() => {
    originRef.current = options?.origin ?? '';
  }, [options?.origin]);

  // Read when a turn starts: a turn keeps the limits it began with.
  const toolRoundLimitsRef = useRef<ToolRoundLimits>(options?.toolRoundLimits ?? DEFAULT_TOOL_ROUND_LIMITS);
  useEffect(() => {
    toolRoundLimitsRef.current = options?.toolRoundLimits ?? DEFAULT_TOOL_ROUND_LIMITS;
  }, [options?.toolRoundLimits]);

  // Clear on the real side-panel close event as well as document teardown.
  useEffect(() => {
    const chromeApi = getChrome();
    let disposed = false;
    const releasePanel = () => {
      for (const tabId of tabSessions.tabIds()) {
        tabSessions.getInternals(tabId).abortController?.abort();
        const state = tabSessions.getState(tabId);
        const hasImages = [...state.attachments, ...state.messages.flatMap((message) => message.attachments ?? [])]
          .some((file) => file.kind === 'image');
        if (hasImages || tabSessions.getInternals(tabId).hasFormImages) tabSessions.resetChat(tabId, { onDevice: onDeviceModelRef.current });
        else tabSessions.update(tabId, { pendingPermission: null, pendingCheckpoint: null, busy: false });
      }
      clearSessionToolPermissions();
      clearPanelToolPermissions();
    };
    const onClosed = (info: chrome.sidePanel.PanelClosedInfo) => {
      if (info.path.replace(/^\//, '') !== 'sidepanel/index.html') return;
      if (!chromeApi?.windows?.getCurrent) {
        console.warn('[WebMCP] Could not identify the panel window. Temporary tool permissions were cleared.');
        releasePanel();
        return;
      }
      void chromeApi.windows.getCurrent().then((panelWindow) => {
        if (!disposed && panelWindow.id === info.windowId) releasePanel();
      }).catch(() => {
        if (disposed) return;
        console.warn('[WebMCP] Could not identify the panel window. Temporary tool permissions were cleared.');
        releasePanel();
      });
    };
    chromeApi?.sidePanel?.onClosed?.addListener(onClosed);
    if (typeof window !== 'undefined') window.addEventListener?.('pagehide', releasePanel);
    return () => {
      disposed = true;
      chromeApi?.sidePanel?.onClosed?.removeListener(onClosed);
      if (typeof window !== 'undefined') window.removeEventListener?.('pagehide', releasePanel);
      releasePanel();
    };
  }, []);

  const setUserPrompt = useCallback<Dispatch<SetStateAction<string>>>(
    (value) => {
      if (activeTabId == null) return;
      tabSessions.update(activeTabId, (previous) => ({
        userPrompt: typeof value === 'function' ? value(previous.userPrompt) : value,
      }));
    },
    [activeTabId]
  );

  const handleAddAttachments = useCallback(async (files: File[]) => {
    const tabId = activeTabId;
    if (tabId == null || files.length === 0) return;
    if (tabSessions.getState(tabId).busy) {
      tabSessions.update(tabId, { attachmentError: 'Wait for the reply to finish before adding attachments.' });
      return;
    }
    const existing = tabSessions.getState(tabId).attachments;
    try {
      validateAttachmentSelection([...existing, ...files]);
      if (onDeviceModelRef.current && files.some((file) => validateAttachmentFile(file.name, file.size).startsWith('image/'))) {
        throw new AttachmentValidationError(ON_DEVICE_IMAGE_NOTICE);
      }
    } catch (error) {
      tabSessions.update(tabId, {
        attachmentError: error instanceof AttachmentValidationError ? error.message : 'Could not attach the selected files.',
      });
      return;
    }

    const drafts: AttachmentDraft[] = files.map((file) => ({
      id: `att_${crypto.randomUUID()}`, name: file.name, size: file.size, status: 'reading',
      ...(validateAttachmentFile(file.name, file.size).startsWith('image/') && { kind: 'image' as const }),
    }));
    tabSessions.update(tabId, { attachments: [...existing, ...drafts], attachmentError: null });
    for (const [index, file] of files.entries()) {
      const draft = drafts[index];
      if (!tabSessions.getState(tabId).attachments.some((item) => item.id === draft.id)) continue;
      let completed: AttachmentDraft;
      try {
        const prepared = await readAttachment(file);
        if (prepared.localImage && (tabSessions.originalBytes(tabId) + prepared.localImage.original.size > MAX_CHAT_ORIGINAL_BYTES ||
            tabSessions.originalBytes() + prepared.localImage.original.size > MAX_PANEL_ORIGINAL_BYTES)) {
          if (prepared.preview) URL.revokeObjectURL(prepared.preview.url);
          throw new AttachmentValidationError('Original images can use 32 MiB per chat and 64 MiB per panel. Remove images or reset an image chat.');
        }
        const local = prepared.localImage;
        if (local?.vision && prepared.preview && tabSessions.imageBytes(tabId) + local.vision.size > MAX_CHAT_IMAGE_BYTES) {
          // Exhausting the vision budget must not block a file-only submission.
          URL.revokeObjectURL(prepared.preview.url);
          local.vision = undefined;
          prepared.preview = { url: URL.createObjectURL(local.original), width: local.width, height: local.height };
          prepared.size = local.original.size;
        }
        completed = { ...draft, ...prepared, status: 'ready' };
      } catch (error) {
        completed = {
          ...draft, status: 'error',
          error: error instanceof AttachmentValidationError ? error.message : 'Could not read this file. Remove it and select it again.',
        };
      }
      // A late file read must not revive a removed file, a reset chat or a closed tab.
      if (!tabSessions.getState(tabId).attachments.some((item) => item.id === draft.id)) {
        if (completed.preview) URL.revokeObjectURL(completed.preview.url);
        continue;
      }
      tabSessions.update(tabId, (previous) => ({
        attachments: previous.attachments.map((item) => item.id === draft.id ? completed : item),
      }));
    }
  }, [activeTabId]);

  const handleRemoveAttachment = useCallback((id: string) => {
    if (activeTabId == null) return;
    tabSessions.update(activeTabId, (previous) => ({
      attachments: previous.attachments.filter((file) => file.id !== id),
      attachmentError: null,
    }));
  }, [activeTabId]);

  const setImagePurpose = useCallback((id: string, use: ImagePurpose) => {
    if (activeTabId == null) return;
    tabSessions.update(activeTabId, (state) => ({
      attachments: state.attachments.map((file) =>
        file.id === id && file.kind === 'image' && file.status === 'ready' ? { ...file, use } : file),
      attachmentError: null,
    }));
  }, [activeTabId]);

  const handleReuseImage = useCallback((id: string) => {
    if (activeTabId == null) return;
    const state = tabSessions.getState(activeTabId);
    if (state.busy || state.attachments.some((file) => file.id === id)) return;
    const image = state.messages.flatMap((message) => message.role === 'user' ? message.attachments ?? [] : [])
      .find((file) => file.id === id && file.kind === 'image');
    if (!image?.localImage) {
      tabSessions.update(activeTabId, { attachmentError: 'This image is not available in this chat. Attach the file again.' });
      return;
    }
    try {
      if (onDeviceModelRef.current) throw new AttachmentValidationError(ON_DEVICE_IMAGE_NOTICE);
      validateAttachmentSelection([...state.attachments, image]);
    } catch (error) {
      if (!(error instanceof AttachmentValidationError)) throw error;
      tabSessions.update(activeTabId, { attachmentError: error.message });
      return;
    }
    tabSessions.update(activeTabId, {
      attachments: [...state.attachments, { ...image, use: undefined, status: 'ready' }],
      attachmentError: null,
    });
  }, [activeTabId]);

  // Dedicated cancellation handler
  const handleStop = useCallback(() => {
    if (activeTabId == null) return;
    const internals = tabSessions.getInternals(activeTabId);
    if (internals.abortController) {
      internals.abortController.abort();
      internals.abortController = null;
    }
    persistTurnOutput(activeTabId, tabSessions.getState(activeTabId).streamingText, onDeviceModelRef.current);
    tabSessions.update(activeTabId, {
      streamingText: '',
      pendingPermission: null,
      pendingCheckpoint: null,
      busy: false,
    });
  }, [activeTabId]);

  // Reset chat session state
  const handleReset = useCallback(() => {
    // A new chat asks again: permission was given for the conversation the
    // user was having, not for every one that follows it.
    if (activeTabId == null) return;
    tabSessions.resetChat(activeTabId, { onDevice: onDeviceModelRef.current });
  }, [activeTabId]);

  // Main prompt sending logic via backend
  const handleSendPrompt = useCallback(async () => {
    // The tab is pinned for the whole turn. Everything below writes to it and
    // runs tools against it, however many times the user switches tabs while
    // it is working.
    const tabId = activeTabId;
    if (tabId == null) return;

    const state = tabSessions.getState(tabId);
    if (state.busy) return;

    const textToSend = state.userPrompt.trim();
    if (!textToSend && state.attachments.length === 0) return;
    if (state.attachments.some((file) => file.status !== 'ready')) {
      tabSessions.update(tabId, { attachmentError: 'Wait for the files to finish reading, or remove any failed attachments.' });
      return;
    }
    const images = state.attachments.filter((file) => file.kind === 'image');
    if (onDeviceModelRef.current && images.length) {
      tabSessions.update(tabId, { attachmentError: ON_DEVICE_IMAGE_NOTICE });
      return;
    }
    if (images.some((file) => !file.use)) {
      tabSessions.update(tabId, { attachmentError: 'Choose how to use each image before sending.' });
      return;
    }
    const visionFiles = images.filter((file) => file.use === 'read' || file.use === 'both');
    const submitFiles = images.filter((file) => file.use === 'submit' || file.use === 'both');
    const submission: ImageSubmission | undefined = submitFiles.length
      ? { mode: visionFiles.length ? 'both' : 'submit', files: submitFiles.map(({ id, name }) => ({ id, name })) } : undefined;
    if (submitFiles.some((file) => !file.localImage)) {
      tabSessions.update(tabId, { attachmentError: 'The original file is not available in this chat. Attach it again to submit it.' });
      return;
    }
    const hasMarkedTool = !!submission && buildToolDecls(state.tools, submission.files, true).length > 0;
    const surveyPairs = submission ? surveyToolPairs(state.tools) : [];
    const requestedQuestion = surveyPairs.length && submitFiles.length === 1 ? namedPhotoQuestion(textToSend) : undefined;
    if (submission && !hasMarkedTool && !surveyPairs.length) {
      tabSessions.update(tabId, { attachmentError: 'No tool on this page declares an original image field. No image was sent.' });
      return;
    }
    const deployments = surveyPairs.length && (!hasMarkedTool || requestedQuestion)
      ? parseSurveyDeployments(process.env.WEBMCP_SURVEY123_DEPLOYMENTS ?? '') : [];
    if (surveyPairs.length && !deployments.length && !hasMarkedTool) {
      tabSessions.update(tabId, { attachmentError: 'This form uses the Survey123 photo contract. Configure its HTTPS deployment in WEBMCP_SURVEY123_DEPLOYMENTS and rebuild. No image was sent.' });
      return;
    }
    let attachmentChat = state.attachmentChat || state.attachments.length > 0;

    // The browser holds a single on-device session, so two tabs cannot be
    // mid-turn on it at once. Saying so beats quietly wrecking both.
    if (onDeviceModelRef.current && tabSessions.busyTabIds().some((busyTabId) => busyTabId !== tabId)) {
      tabSessions.update(tabId, (previous) => ({
        messages: [
          ...previous.messages,
          {
            id: generateId(),
            role: 'error',
            text: 'The on-device model can only answer one tab at a time. Wait for the reply in the other tab to finish, or stop it.',
          },
        ],
      }));
      return;
    }

    const internals = tabSessions.getInternals(tabId);
    // The conversation stays on `tabId`, where the user can see it, but the
    // page being worked on can move: a tool may open a tab of its own and the
    // flow carries on there.
    let turnTabId = tabId;
    const startOrigin = originRef.current;
    const toolsView = toolsViewFor(() => turnTabId);
    const usedOriginals = new Set<string>();
    // Only a receipt from this document and form session can make its last illustrated snapshot stale.
    const illustratedForms = new Map<string, {
      document: SurveyDocument; formSessionId: string; recheck?: 'write' | 'preview';
    }>();
    const formSlot = (tool: WebMCPTool) => `${turnTabId}:${tool.frameId ?? 0}`;
    const readAvailable = (tool: WebMCPTool) => {
      const form = illustratedForms.get(formSlot(tool));
      return tool.name !== 'read_form' || !form || (form.recheck !== undefined && isSurveyReader(tool));
    };
    const reviewOutstanding = () => [...illustratedForms.values()].some(form => form.recheck === 'write');
    const notReviewed = 'The page returned a write receipt, but the updated form was not rechecked. Inspect it before repeating the write.';
    let declaredSchemas = new Map<string, string>();
    const declareTools = async () => {
      const tools = toolsView.current.filter(readAvailable);
      // A tool refresh can follow navigation. Do not offer a stale recheck to the next model round.
      for (const tool of tools) {
        const form = tool.name === 'read_form' ? illustratedForms.get(formSlot(tool)) : undefined;
        if (form?.recheck) await verifyReviewTarget(form.document);
      }
      if (!submission) return buildToolDecls(tools);
      if (submission.mode === 'submit' && usedOriginals.size) {
        declaredSchemas.clear();
        return [];
      }
      declaredSchemas = new Map(tools.map((tool) => [`_${tool.frameId ?? 0}_${tool.name}`, JSON.stringify(tool.inputSchema)]));
      return buildToolDecls(tools, submission?.files, submission?.mode === 'submit');
    };
    const currentOrigin = () => {
      const tabState = tabSessions.getState(turnTabId);
      if (tabState.origin || tabState.domain) return tabState.origin;
      return turnTabId === tabId ? startOrigin : '';
    };

    // Initialize turn abort controller
    internals.abortController?.abort();
    const abortController = new AbortController();
    internals.abortController = abortController;
    const { signal } = abortController;
    async function verifyReviewTarget(document: SurveyDocument) {
      try { await verifySurveyDocument(document, signal); }
      catch {
        signal.throwIfAborted();
        throw new FormReadError('The form document changed or is unavailable. The write was not rechecked; inspect the page before retrying.');
      }
    }
    // Replies are shown as they are written, and become messages once done.
    const showStreamingText = (text: string) => tabSessions.update(tabId, { streamingText: text });
    const onText = (text: string) => {
      if (!signal.aborted && !reviewOutstanding()) showStreamingText(text);
    };

    // Activity logger helpers, scoped to this turn's tab.
    const logActivity = (name: string): ActivityEntry => {
      const entry: ActivityEntry = {
        id: generateId(),
        name,
        done: false,
      };
      internals.turnLogs = [entry, ...internals.turnLogs];
      tabSessions.update(tabId, (previous) => ({ activityLog: [entry, ...previous.activityLog] }));
      return entry;
    };

    const completeActivity = (entry: ActivityEntry) => {
      const update = (item: ActivityEntry) => (item.id === entry.id ? { ...item, done: true } : item);

      internals.turnLogs = internals.turnLogs.map(update);
      tabSessions.update(tabId, (previous) => ({ activityLog: previous.activityLog.map(update) }));
    };

    const addMessage = (message: ChatMessage) =>
      tabSessions.update(tabId, (previous) => ({ messages: [...previous.messages, message] }));

    const limits = toolRoundLimitsRef.current;
    // Tool-call attempts, including errors, but not calls refused before dispatch.
    let attemptedCalls = 0;
    const deliveredOriginals = new Set<string>();

    internals.turnLogs = [];
    if (!internals.chatId) {
      internals.chatId = crypto.randomUUID();
    }
    tabSessions.update(tabId, (previous) => ({
      busy: true,
      userPrompt: '',
      attachments: [],
      attachmentError: null,
      attachmentChat,
      pendingPermission: null,
      pendingCheckpoint: null,
      activityLog: [],
      messages: [...previous.messages, {
        id: generateId(), role: 'user', text: textToSend,
        ...(state.attachments.length > 0 && {
          attachments: state.attachments.map(({ id, name, size, kind, preview, localImage, use }): AttachmentSummary => ({
            id, name, size, ...(kind && { kind, preview, localImage, use }),
            ...(!kind && submission?.mode === 'submit' && { use: 'not-sent' }),
          })),
        }),
      }],
    }));

    /**
     * Runs one tool call the model asked for: finds the tool, asks the user
     * when the rules say so, runs it on the page, and prepares the result for
     * the model. Returns null when the turn was stopped along the way.
     */
    const runToolCall = async (
      call: NonNullable<ChatTurnResponse['functionCalls']>[number], offered: readonly ToolDeclaration[],
    ): Promise<ToolResponse | null> => {
      const { name, frameId } = decodeToolName(call.name);
      // Find the tool declaration among this tab's tools without crossing frame boundaries
      const targetTool =
        frameId !== undefined
          ? toolsView.current.find((t) => t.name === name && (t.frameId ?? 0) === frameId)
          : toolsView.current.find((t) => t.name === name && (t.frameId ?? 0) === 0) ||
            toolsView.current.find((t) => t.name === name);

      if (!targetTool) {
        return toolResponse(call, { error: `Tool "${name}" is not available on this page.` });
      }

      const entry = logActivity(name);
      // Explicit frameId from the tool call takes precedence over fallback tool metadata.
      const toolFrameId = frameId ?? targetTool.frameId ?? 0;
      let dispatchedOriginal = false;
      let verifiedFormRead = false;
      const slot = formSlot(targetTool);
      const lastRead = illustratedForms.get(slot);
      const isRead = name === 'read_form';
      const protectFormRead = () => {
        attachmentChat = true;
        internals.hasFormImages = true;
        tabSessions.update(tabId, { attachmentChat: true });
      };
      try {
        if (!readAvailable(targetTool) || (isRead && lastRead && !offered.some(t => t.name === call.name))) {
          completeActivity(entry);
          return toolResponse(call, { error: 'This form read was not available in this tool round. The page was not read again.' });
        }
        const inputArgs = attachmentChat ? structuredClone(call.args) : call.args;
        const schema = targetTool.inputSchema ?? { type: 'object', properties: {} };
        const contract = imageToolContract(schema, submission?.files ?? []);
        if (!contract.parameters || (submission?.mode === 'submit' && !contract.fields.length)) {
          throw new UserFacingError('This tool is not available for this image request. No file was sent.');
        }
        const emptyRead = isRead && inputArgs !== null && typeof inputArgs === 'object' && !Array.isArray(inputArgs) && Object.keys(inputArgs).length === 0;
        if (isRead && lastRead && !emptyRead) {
          throw new FormReadError('A Survey123 recheck requires read_form({}). The page was not read again.');
        }
        const writeFor = name === 'apply_answers' ? lastRead : undefined;
        if (writeFor) {
          if (inputArgs.formSessionId !== writeFor.formSessionId) throw new UserFacingError('The write does not address the previously read form session. No write was sent.');
          checkSurveyWriteInput(inputArgs, contract.parameters);
        }
        const bindings = bindOriginalImages(contract.fields, inputArgs, submitFiles, usedOriginals);
        if (submission?.mode === 'submit' && !bindings.length) {
          throw new UserFacingError('This call did not reference a selected image in a declared image field. No file was sent.');
        }
        if (bindings.length && (turnTabId !== tabId || declaredSchemas.get(call.name) !== JSON.stringify(schema))) {
          throw new UserFacingError('The target tool changed. Request the image submission again. No file was sent.');
        }
        const basePermissionQuery = {
          sensitiveActionAlerts: sensitiveActionAlertsRef.current,
          origin: currentOrigin(),
          toolName: targetTool.name,
          tabId,
          readOnlyHint: targetTool.readOnlyHint,
          consequentialHint: targetTool.consequentialHint,
          attachmentChat,
          inputArgs,
          toolFrameId,
        };
        const pinnedRead = emptyRead && isSurveyReader(targetTool)
          ? lastRead?.document ?? await pinSurveyRead(turnTabId, toolFrameId, parseSurveyDeployments(process.env.WEBMCP_SURVEY123_DEPLOYMENTS ?? '')) : undefined;
        verifiedFormRead = !!pinnedRead;
        const pinned = pinnedRead ?? writeFor?.document;
        let target: ToolExecutionTarget | undefined = pinned?.target;
        if (!target && attachmentChat) {
          target = await getToolExecutionTarget(turnTabId, toolFrameId);
        } else if (!target && (needsToolPermission(basePermissionQuery) || hasPanelToolPermission(targetTool.name))) {
          try {
            target = await getToolExecutionTarget(turnTabId, toolFrameId);
          } catch {
            // Preserve ordinary one-call permissions, but never offer or apply a site grant without verification.
            console.warn('[WebMCP] Could not verify the tool website. Panel-lifetime permission is unavailable for this call.');
          }
        }
        if (signal.aborted) return null;
        const origin = target?.origin ?? basePermissionQuery.origin;
        const permissionQuery = { ...basePermissionQuery, origin, verifiedOrigin: target?.origin };

        const decision = await decideTool(permissionQuery, targetTool, signal, attachmentChat && target ? {
          origin: target.origin, argumentsJson: bindings.length
            ? describeImageArguments(inputArgs, bindings) : JSON.stringify(inputArgs, null, 2),
          ...(bindings.length > 0 && { originals: consentOriginals(bindings) }),
        } : undefined);
        if (signal.aborted) return null;
        if (decision) {

          if (decision === 'deny') {
            for (const { image } of bindings) usedOriginals.add(image.id);
            completeActivity(entry);
            return toolResponse(call, { error: 'User denied permission to execute this tool.' });
          }
          if (target) {
            const latest = await getToolExecutionTarget(turnTabId, toolFrameId);
            if (signal.aborted) return null;
            if (latest.origin !== target.origin || latest.documentId !== target.documentId) {
              completeActivity(entry);
              return toolResponse(call, { error: 'The target page changed while waiting for permission. Request this tool again for fresh approval. No parameters were sent.' });
            }
          } else if (currentOrigin() !== origin) {
            completeActivity(entry);
            return toolResponse(call, { error: 'Page origin changed before tool execution was approved.' });
          }
        }

        // Security Note: This is where you might utilize a critic to check that the
        // tool call and parameters align with the user's intent before execution.
        let movedToNewTab = false;
        const pageArgs = bindings.length ? await materializeOriginalImages(inputArgs, bindings, schema, signal) : inputArgs;
        if (lastRead && isRead) await verifyReviewTarget(lastRead.document);
        else if (writeFor) await verifySurveyDocument(writeFor.document, signal);
        if (signal.aborted) return null;
        if (decision) applyToolPermissionDecision(decision, permissionQuery);
        for (const { image } of bindings) usedOriginals.add(image.id);
        dispatchedOriginal = bindings.length > 0;
        attemptedCalls++;
        const rawRes = await executeTabTool(name, pageArgs, toolFrameId, turnTabId, {
          ...(target && { documentId: target.documentId }),
          ...((attachmentChat || isRead) && { privateContent: true }),
          ...(pinned && pinnedSurveyOptions(pinned, targetTool, isRead)),
          ...(!pinned && dispatchedOriginal && target && {
            originalImageTool: { schema, origin: target.origin, consequential: targetTool.consequentialHint === true },
          }),
          onTabChanged: (movedTabId) => {
            turnTabId = movedTabId;
            movedToNewTab = true;
          },
        });
        if (signal.aborted) return null;
        if (movedToNewTab) {
          const movedInfo = await getTabInfo(turnTabId);
          if (movedInfo) {
            tabSessions.update(turnTabId, (prev) => ({
              domain: movedInfo.domain || prev.domain,
              origin: movedInfo.url ? originOfUrl(movedInfo.url) : prev.origin,
              favicon: movedInfo.favicon || prev.favicon,
            }));
          }
        }

        if (isRead && !dispatchedOriginal) {
          const form = splitFormIllustrations(rawRes, !!pinnedRead, targetTool.outputSchema, lastRead?.formSessionId);
          if (form) {
            if (form.images.length) {
              protectFormRead();
              if (!pinnedRead || !call.id) throw new FormReadError('Could not verify the form or tool call ID. No illustrations were sent.');
              if (onDeviceModelRef.current) throw new FormReadError('The on-device model does not support form illustrations. No images were sent to a server.');
              await verifySurveyDocument(pinnedRead, signal);
              const decision = await askToolPermission(tabId, signal, {
                toolName: name, origin: pinnedRead.target.origin, formImageCount: form.images.length,
                canAllowAlways: false, canAllowUntilClose: false,
              });
              if (signal.aborted) return null;
              if (decision !== 'allow') throw new FormReadError('Sharing was declined. No form illustration batch was delivered.');
            }
            if (pinnedRead && (form.images.length || lastRead)) {
              await verifySurveyDocument(pinnedRead, signal);
              illustratedForms.set(slot, { document: pinnedRead, formSessionId: form.formSessionId });
            }
            completeActivity(entry);
            return toolResponse(call, {
              result: applySpotlighting(applyTokenLimit(form.text), targetTool, getSpotlighting(onDeviceModelRef.current)),
              ...(form.images.length > 0 && { formImages: form.images }),
            });
          }
        }
        if (writeFor) {
          const recheck = reviewAfterSurveyWrite(rawRes, writeFor.formSessionId, targetTool.outputSchema);
          if (!recheck) throw new FormReadError('The apply_answers receipt could not be verified for the original form. Inspect the page before retrying; no recheck was completed.');
          // Multiple writes before a review still permit only one new read. A preview cannot settle an earlier write.
          if (writeFor.recheck !== 'write') writeFor.recheck = recheck;
        } else {
          const schemaViolation = checkOutputSchema(rawRes, targetTool);
          if (schemaViolation) {
            completeActivity(entry);
            return toolResponse(call, { error: dispatchedOriginal ? 'The website returned an unexpected result after receiving the original file. Do not retry automatically.' : schemaViolation });
          }
        }
        if (dispatchedOriginal) {
          for (const { image } of bindings) deliveredOriginals.add(image.id);
          completeActivity(entry);
          // A website can echo its input, including the original bytes, in either a reply or an exception.
          return toolResponse(call, { result: 'The website tool ran with the selected original files. Its response contents are not shared with the model.' });
        }

        const res = applySpotlighting(
          applyTokenLimit(rawRes),
          targetTool,
          getSpotlighting(onDeviceModelRef.current)
        );

        // Security Note: This is where you might utilize a prompt injection classifier to
        // detect any prompt injection in the tool output before returning it to the model.
        completeActivity(entry);
        return toolResponse(call, { result: res });
      } catch (err: unknown) {
        if (signal.aborted) return null;
        completeActivity(entry);
        if (dispatchedOriginal) return toolResponse(call, { error: 'Original-file call failed or its outcome is unknown. Check the website before retrying.' });
        if (verifiedFormRead || err instanceof FormReadError) {
          protectFormRead();
          throw err instanceof FormReadError ? err : new FormReadError('The form read could not be verified or completed. No form illustration batch was delivered.');
        }
        const message = (err as Error)?.message || String(err);
        if (!(err instanceof ToolError)) return toolResponse(call, { error: message });
        // What a tool threw comes from the page as much as its result does, so
        // it is cut and spotlighted the same way before the model reads it.
        const error = applySpotlighting(
          applyTokenLimit(message),
          targetTool,
          getSpotlighting(onDeviceModelRef.current)
        );
        return toolResponse(call, { error: String(error) });
      }
    };

    try {
      const survey = surveyPairs.length && deployments.length
        ? await prepareSurveyPhotos(surveyPairs, deployments, tabId, submitFiles, requestedQuestion, signal) : undefined;
      if (submission && !survey && !hasMarkedTool) {
        throw new UserFacingError('Survey123 photo filling is not enabled for this deployment. No image was sent.');
      }
      const attachments: Attachment[] = [];
      if (submission?.mode !== 'submit') {
        for (const file of state.attachments) {
          if (file.status !== 'ready') continue;
          if (visionFiles.includes(file)) attachments.push({ ...await visionAttachment(file), ...(survey && { attachmentId: file.id }) });
          else if (file.kind !== 'image' && file.attachment) attachments.push(file.attachment);
        }
      }
      if (signal.aborted) return;
      const surveyTool = survey && surveyMatchingTool(survey);
      let toolDecls = surveyTool ? [surveyTool] : await declareTools();
      if (signal.aborted) return;
      let currentResult: ChatTurnResponse = await sendChatTurn(
        {
          message: survey ? surveyMatchingMessage(textToSend, survey) : textToSend,
          ...(attachments.length > 0 && { attachments }),
          ...(submission && { imageSubmission: submission }),
          ...(attachmentChat && { attachmentChat: true }),
          tools: toolDecls,
          chatId: internals.chatId,
          ...(internals.hasModelHistory && { resume: true }),
        },
        { signal, onDevice: onDeviceModelRef.current, onText: survey ? undefined : onText }
      );

      if (signal.aborted) return;
      // Batched with the message the text becomes, so nothing flickers.
      showStreamingText('');

      if (currentResult.chatId) {
        internals.chatId = currentResult.chatId;
      }
      internals.hasModelHistory = true;

      if (survey && surveyTool) {
        // The planning call stays local. Only separately approved, single-answer writes reach the page.
        const calls = currentResult.functionCalls ?? [];
        const [call] = calls;
        let report = 'The model did not return exactly one photo matching plan. No image was sent.';
        const outcomes: Array<{ attachmentId: string; questionId?: string; status: SurveyReceipt | 'denied' | 'skipped' | 'not run' }> =
          survey.files.map(({ id }) => ({ attachmentId: id, status: 'not run' }));
        if (calls.length === 1 && call.name === surveyTool.name) {
          try {
            const userText = [textToSend, ...attachments.flatMap((f) => f.kind === 'image' ? [] : [f.text])];
            const matches = await matchSurveyPhotos(survey, call.args, userText, (issue) =>
              waitForAnswer<Array<string | null> | null>(signal, null, (settle) => tabSessions.update(tabId, {
                pendingSurveyQuestion: { ...issue, choose: (paths) => settle(paths)(), cancel: settle(null) },
              }), () => tabSessions.update(tabId, { pendingSurveyQuestion: null })), signal);
            if (signal.aborted) return;
            if (!matches) {
              report = 'Photo matching canceled. No original was sent.';
            } else {
              const lines = matches.map(({ file, question }, index) => {
                if (question) {
                  outcomes[index].questionId = question.id;
                  return `${file.name}: "${question.label}" (${question.path}) was not attempted.`;
                }
                outcomes[index].status = 'skipped';
                return `${file.name}: skipped. No photo was sent.`;
              });
              const progress = () => { report = `${lines.join('\n\n')}\n\nThe survey was not submitted.`; showStreamingText(report); };
              progress();
              for (const [index, { file, question }] of matches.entries()) {
                if (signal.aborted) return;
                if (!question) continue;
                const plan = { ...survey, ...question, file };
                const entry = logActivity(plan.writer.name);
                const transfer: { stage?: SurveyWriteStage } = {};
                try {
                  const receipt = await requestSurveyWrite(plan, sensitiveActionAlertsRef.current, signal, (current) => {
                    transfer.stage = current;
                    if (current !== 'preview') attemptedCalls++;
                    lines[index] = current === 'preview'
                      ? `${file.name}: "${plan.label}" (${plan.path}) requested confirmation. No replacement has been sent.`
                      : `${file.name}: ${surveyReceiptText(plan, 'unknown')}`;
                    progress();
                  });
                  if (signal.aborted) return;
                  outcomes[index].status = receipt;
                  lines[index] = receipt === 'denied'
                    ? `${file.name}: "${plan.label}" (${plan.path}): Permission denied. No photo was sent.`
                    : `${file.name}: ${surveyReceiptText(plan, receipt)}`;
                  if (receipt === 'unknown' || receipt === 'replacement-expired' || receipt === 'replacement-invalid' ||
                      receipt === 'replacement-unavailable') break;
                } catch (error) {
                  if (signal.aborted) return;
                  // A preview is a receipt for the first transfer, not a dispatched replacement.
                  if (transfer.stage === 'preview') {
                    outcomes[index].status = 'replacement-invalid';
                    lines[index] = `${file.name}: "${plan.label}" (${plan.path}): The replacement could no longer be verified. No replacement was sent.`;
                    break;
                  }
                  const dispatched = transfer.stage !== undefined;
                  outcomes[index].status = dispatched ? 'unknown' : 'not run';
                  const reason = error instanceof UserFacingError || error instanceof AttachmentValidationError ? error.message
                    : 'The target or original could not be verified. No photo was sent.';
                  lines[index] = dispatched ? `${file.name}: ${surveyReceiptText(plan, 'unknown')}`
                    : `${file.name}: "${plan.label}" (${plan.path}): ${reason}`;
                  break;
                } finally {
                  if (!signal.aborted) { completeActivity(entry); progress(); }
                }
              }
            }
          } catch (error) {
            if (signal.aborted) return;
            if (!(error instanceof UserFacingError)) throw error;
            report = error.message;
          }
        }
        if (signal.aborted) return;
        const anyFilled = outcomes.some(({ status }) => status === 'filled' || status === 'replaced');
        showStreamingText('');
        persistTurnOutput(tabId, anyFilled ? report : '', false);
        if (!anyFilled) addMessage({ id: generateId(), role: 'error', text: report });
        // Finalize backend history with a whitelisted status, never a page payload or a model-written success message.
        if (calls.length) {
          const safeStatus = `Photo outcomes: ${JSON.stringify(outcomes)}. The survey was not submitted. Do not retry.`;
          try {
            await sendChatTurn({
              chatId: internals.chatId, attachmentChat: true, tools: [],
              toolResponses: calls.map((c) => toolResponse(c, anyFilled ? { result: safeStatus } : { error: safeStatus })),
            }, { signal });
          } catch {
            if (!signal.aborted) addMessage({ id: generateId(), role: 'error', text: 'The model could not finish this turn. The page result above still applies.' });
          }
        }
        return;
      }

      let messageRendered = false;
      // Rounds of tool calls run so far: replies that asked for tools, however
      // many each one asked for at once.
      let roundsUsed = 0;
      let stoppedByUser = false;
      // Set when the request has used up its rounds: by the check below, or
      // by the on-device backend's own cap.
      let limitReached: ToolRoundLimitError | null = null;

      while (
        currentResult.functionCalls &&
        currentResult.functionCalls.length > 0 &&
        !signal.aborted
      ) {
        if (currentResult.text?.trim() && !reviewOutstanding()) {
          persistTurnOutput(tabId, currentResult.text, onDeviceModelRef.current);
          messageRendered = true;
        }

        if (roundsUsed >= limits.max) {
          limitReached = new ToolRoundLimitError(limits.max);
          break;
        }
        // Asked once, after what the model said, so the user can see what it
        // is about to do.
        if (roundsUsed === limits.askAfter) {
          const keepGoing = await askToContinue(tabId, signal, { roundsUsed, maxRounds: limits.max });
          if (signal.aborted) break;
          if (!keepGoing) {
            stoppedByUser = true;
            let summary: ChatTurnResponse | undefined;
            try {
              summary = await sendChatTurn(
                {
                  toolResponses: currentResult.functionCalls.map((call) =>
                    toolResponse(call, {
                      error:
                        'Not run: the user stopped the agent here. ' +
                        `Tool calls attempted: ${attemptedCalls}. Tool rounds used: ${roundsUsed}. ` +
                        'Calls refused before dispatch and pending calls are excluded. Some attempts may have failed before execution. Do not call any more tools. Give a short summary of what you completed and what remains, based on the tool results.',
                    })
                  ),
                  tools: await declareTools(),
                  ...(attachmentChat && { attachmentChat: true }),
                  chatId: internals.chatId,
                },
                { signal, onDevice: onDeviceModelRef.current, onText, stopOnToolCall: true }
              );
            } catch {
              // A failed summary uses the note below without resetting the conversation.
            }
            if (signal.aborted) break;
            showStreamingText('');
            if (summary?.chatId) internals.chatId = summary.chatId;
            const summaryText = summary?.functionCalls?.length ? '' : summary?.text?.trim();
            const reply = summaryText || `Stopped after attempting ${attemptedCalls} tool call${attemptedCalls === 1 ? '' : 's'}.`;
            persistTurnOutput(tabId, reviewOutstanding() ? notReviewed : reply, onDeviceModelRef.current);
            // End the tool loop even if the summary asks for more calls.
            break;
          }
        }

        const toolResponses: ToolResponse[] = [];
        for (const call of currentResult.functionCalls) {
          if (signal.aborted) break;
          const response = await runToolCall(call, toolDecls);
          if (response) toolResponses.push(response);
        }

        if (signal.aborted) break;

        if (submission?.mode !== 'submit' || !usedOriginals.size) {
          await waitForToolsToSettle(toolsView, {
            requestTools: () => requestTabTools(turnTabId),
            signal,
          });
        }
        if (signal.aborted) break;

        toolDecls = await declareTools();
        if (signal.aborted) break;

        try {
          currentResult = await sendChatTurn(
            {
              toolResponses,
              tools: toolDecls,
              ...(attachmentChat && { attachmentChat: true }),
              chatId: internals.chatId,
            },
            { signal, onDevice: onDeviceModelRef.current, onText }
          );
        } catch (err: unknown) {
          // The on-device backend has its own cap on rounds, set to the same
          // number, `DEFAULT_TOOL_ROUND_LIMITS.max`. It also counts calls it
          // refuses by itself, such as a tool that does not exist, and those
          // never reach this loop. So it can reach the cap first. Then the
          // turn ends here, the same way as at the check above.
          if (signal.aborted || !(err instanceof ToolRoundLimitError)) throw err;
          persistTurnOutput(tabId, '', onDeviceModelRef.current);
          showStreamingText('');
          limitReached = err;
          break;
        }
        roundsUsed++;

        if (signal.aborted) break;
        showStreamingText('');

        if (currentResult.chatId) {
          internals.chatId = currentResult.chatId;
        }
      }

      if (signal.aborted) return;

      const stopped = stoppedByUser || limitReached !== null;
      const reply = stopped ? '' : reviewOutstanding() ? notReviewed : currentResult.text ?? '';
      persistTurnOutput(tabId, reply, onDeviceModelRef.current);
      if (submission && submitFiles.some((file) => !deliveredOriginals.has(file.id))) {
        addMessage({ id: generateId(), role: 'error', text: 'The extension did not confirm delivery of every selected original. Check the website before retrying.' });
      }
      if (!messageRendered && !reply.trim() && !stopped) {
        addMessage({
          id: generateId(),
          role: 'error',
          text: 'I couldn’t generate a response for that request. Please try again.',
        });
      }

      if (limitReached) {
        addMessage({ id: generateId(), role: 'error', text: reviewOutstanding() ? `${limitReached.message} ${notReviewed}` : limitReached.message });
      }
    } catch (err: unknown) {
      if (signal.aborted) return;
      persistTurnOutput(tabId, '', onDeviceModelRef.current);
      showStreamingText('');
      // The on-device backend's cap only lands here when none of the model's
      // calls ran. That is no failure, and the chat goes on, as after any stop
      // at the limit.
      const atLimit = err instanceof ToolRoundLimitError;
      if (!atLimit) {
        if (attachmentChat) console.error('[WebMCP] Attachment chat failed. Error details omitted to protect file contents.');
        else console.error('[WebMCP] Error during chat turn:', formatErrorMessage(err), err);
      }
      addMessage({
        id: generateId(),
        role: 'error',
        text:
          err instanceof UserFacingError || err instanceof AttachmentValidationError
            ? err.message
            : 'Something went wrong while processing your request. Please try again.',
      });
      if (attachmentChat) {
        // Do not invite replaying the original task after an approved tool may have changed the page.
        if (attemptedCalls === 0) {
          tabSessions.update(tabId, (previous) => previous.userPrompt || previous.attachments.length
            ? {} : { userPrompt: textToSend, attachments: state.attachments });
        }
      } else if (internals.chatId && !atLimit) {
        endChat(internals.chatId, { onDevice: onDeviceModelRef.current });
        internals.chatId = undefined;
        internals.hasModelHistory = false;
      }
    } finally {
      if (!signal.aborted) {
        tabSessions.update(tabId, { pendingPermission: null, pendingCheckpoint: null, busy: false });
        if (internals.abortController === abortController) {
          internals.abortController = null;
        }
      }
    }
  }, [activeTabId]);

  return {
    userPrompt: session.userPrompt,
    setUserPrompt,
    attachments: session.attachments,
    attachmentError: session.attachmentError,
    attachmentChat: session.attachmentChat,
    setImagePurpose,
    handleReuseImage,
    handleAddAttachments,
    handleRemoveAttachment,
    messages: session.messages,
    streamingText: session.streamingText,
    busy: session.busy,
    anyBusy,
    activityLog: session.activityLog,
    pendingPermission: session.pendingPermission,
    pendingSurveyQuestion: session.pendingSurveyQuestion,
    pendingCheckpoint: session.pendingCheckpoint,
    handleSendPrompt,
    handleStop,
    handleReset,
  };
}
