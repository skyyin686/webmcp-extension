/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export interface SurveyDeployment {
  origin: string;
  pathname: string;
}

/** Administrator-supplied HTTPS origins, optionally narrowed to a complete path segment. */
export function parseSurveyDeployments(setting = ''): SurveyDeployment[] {
  return setting.split(/[,\s]+/).filter(Boolean).map((entry) => {
    const invalid = () => new Error('WEBMCP_SURVEY123_DEPLOYMENTS requires exact HTTPS URLs, without credentials, wildcards, query strings or fragments.');
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw invalid();
    }
    if (!entry.startsWith('https://') || /[*\\?#]|%(?:2f|5c|2e|25)|\/\.{1,2}(?:\/|$)/i.test(entry) ||
        url.protocol !== 'https:' || !url.hostname || url.username || url.password) throw invalid();
    return { origin: url.origin, pathname: url.pathname.replace(/\/+$/, '') || '/' };
  });
}

export function isSurveyDeployment(configured: readonly SurveyDeployment[], target: SurveyDeployment): boolean {
  if (!target.pathname.startsWith('/') || /%(?:2f|5c|2e|25)|\\/i.test(target.pathname)) return false;
  return configured.some(({ origin, pathname }) => target.origin === origin &&
    (pathname === '/' || target.pathname === pathname || target.pathname.startsWith(`${pathname}/`)));
}
