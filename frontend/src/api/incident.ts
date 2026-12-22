import { config } from '../config';

export const KEY='incident-key';/**saved per tab, so each tab is one person */

export class Closed extends Error {}/**ended or left, stop everything */

/** call the incident server */
export async function call<T>(path: string, body?: unknown): Promise<T> {
  const res=await fetch(`${config.apiUrl}/api/incidents${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-incident-key': sessionStorage.getItem(KEY) ?? '' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(4000),/**do not wait forever on bad network */
  });
  const data=await res.json();
  if (res.status === 410 || res.status === 401) throw new Closed(data.error);
  if (!res.ok) throw new Error(data.error ?? 'Something went wrong');
  return data as T;
}

const PAST='my-incidents';/**incidents I started, so I can open history later */
export interface PastIncident {
  name: string;
  key: string;
  startedAt: number;
}
export const pastIncidents=() => JSON.parse(localStorage.getItem(PAST) ?? '[]') as PastIncident[];
export const rememberIncident=(i: PastIncident) => localStorage.setItem(PAST, JSON.stringify([i, ...pastIncidents()].slice(0, 20)));

/** id made here, so sending the same thing twice is saved once */
export const newId=() => `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

/** photo needs the key, so fetch it and make a local link */
export async function photoUrl(id: string): Promise<string> {
  const res=await fetch(`${config.apiUrl}/api/incidents/photo/${id}`, { headers: { 'x-incident-key': sessionStorage.getItem(KEY) ?? '' } });
  if (!res.ok) throw new Error('Photo did not load');
  return URL.createObjectURL(await res.blob());
}
