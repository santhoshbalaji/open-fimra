import { signal } from '@angular/core';

type Catalog = Record<string, string>;
const active = signal({ language: 'en', messages: {} as Catalog });
const catalogs = new Map<string, Catalog>();
let request = 0;

// API messages and saved report notes may carry the original case wording.
const serverMessages = new Map([
  ['Non-forest', 'Outside tree cover'],
  ['Alert not found.', 'Case not found.'],
  ['Invalid alert ID.', 'Invalid case ID.'],
  ['An officer in this area must assign the alert.', 'An officer in this area must assign the case.'],
  ['Assign the alert before requesting support.', 'Assign the case before requesting support.'],
  ['Choose a unit you can route this alert to.', 'Choose a unit you can route this case to.'],
  ['Provide a unit and a reason for assigning this alert.', 'Provide a unit and a reason for assigning this case.'],
  ['This unit already leads the alert.', 'This unit already leads the case.'],
  ['An operations form cannot fill in values from an alert.', 'An operations form cannot fill in values from a case.'],
  ['Choose a provisional damage assessment for this alert.', 'Choose a provisional damage assessment for this case.'],
  ['The area attributable to this alert cannot exceed the total burnt area.', 'The area attributable to this case cannot exceed the total burnt area.'],
  ['A supervising officer can link a prescribed burn to an alert.', 'A supervising officer can link a prescribed burn to a case.'],
  ['Approve the burn authorisation before linking an alert.', 'Approve the burn authorisation before linking a case.'],
  ['Burn or alert not found.', 'Burn or case not found.'],
  ['This alert already belongs to another prescribed burn.', 'This case already belongs to another prescribed burn.'],
  ['Only a supervising officer may reopen an incident or alert.', 'Only a supervising officer may reopen an incident or case.'],
  ['Detections and alerts are counted by the time of the satellite observation, with the same rules as the control-room dashboard.',
    'Detections and cases are counted by the time of the satellite observation, with the same rules as the control-room dashboard.'],
  ["Steps, active and closed alerts, overdue alerts and field reports show each alert's state when the report was made.",
    "Steps, active and closed cases, overdue cases and field reports show each case's state when the report was made."],
  ['An alert is overdue when it has stayed at its step longer than the shortest time limit for leaving that step.',
    'A case is overdue when it has stayed at its step longer than the shortest time limit for leaving that step.'],
  ['Alert raised is the time from the satellite observation to the alert. Every other response time runs from the alert being raised to the first time the step log records that step. The median is the middle value; the 90th percentile is the value 9 in 10 alerts reached within.',
    'Case opening measures time from the satellite observation to the creation of a case. For every other step, time runs from case opening to when the step was first recorded. The median is the middle value. The 90th percentile is the time within which 9 in 10 cases reached the step.'],
  ['Incidents are those with at least one alert in the period. An incident counts as opened in the period when its first alert you can see was observed in the period.',
    'Incidents are those with at least one case in the period. An incident counts as opened in the period when its first case you can see was observed in the period.'],
  ["Field reports are the forms submitted for the period's alerts. A form is missing when an alert is at a step that needs it and no submission counts for it.",
    "Field reports are the forms submitted for the period's cases. A form is missing when a case is at a step that needs it and no submission counts for it."],
]);

export const language = () => active().language;
export const formatLocale = (code = language()) => code === 'en' ? 'en-IN' : code === 'hi' ? 'hi-IN' : code;

export function translate(message: string, values: readonly unknown[] = []): string {
  const messages = active().messages;
  const key = serverMessages.get(message) ?? message;
  const text = Object.hasOwn(messages, key) ? messages[key] : key;
  return values.length ? text.replace(/\{(\d+)\}/g, (_, index) => String(values[+index] ?? '')) : text;
}

export function matchLanguage(candidate: string, supported: readonly string[]): string | undefined {
  const code = candidate.toLowerCase();
  return supported.find(tag => tag.toLowerCase() === code) ??
    supported.find(tag => tag.toLowerCase() === code.split('-')[0]);
}

export function preferredLanguage(supported: readonly string[], workspace?: string): string {
  for (const candidate of [workspace, ...(navigator.languages ?? [navigator.language])]) {
    const match = candidate && matchLanguage(candidate, supported);
    if (match) return match;
  }
  return 'en';
}

export function languageName(code: string): string {
  try {
    return new Intl.DisplayNames([code], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

export async function activateLanguage(code: string): Promise<void> {
  const id = ++request;
  let messages = catalogs.get(code);
  if (!messages && code !== 'en') {
    try {
      const response = await fetch(new URL('locales/' + encodeURIComponent(code) + '.json', document.baseURI));
      if (response.ok) {
        messages = await response.json() as Catalog;
        catalogs.set(code, messages);
      }
    } catch {
      // Keep the current language if an optional catalog cannot be downloaded.
    }
    if (!messages) return;
  }
  if (id === request) {
    document.documentElement.lang = code;
    active.set({ language: code, messages: messages ?? {} });
  }
}
