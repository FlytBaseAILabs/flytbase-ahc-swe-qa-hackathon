import { createContext, useContext, useEffect, useState, type PropsWithChildren } from 'react';
import type { InjectedBugKind } from '@cockpit/protocol';
import { apiFetch } from './api/client';

const BugSwitchesContext = createContext<ReadonlySet<InjectedBugKind> | null>(null);

export function BugSwitchesProvider({ children }: PropsWithChildren) {
  const [bugs, setBugs] = useState<ReadonlySet<InjectedBugKind> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    apiFetch<{ bugs: InjectedBugKind[] }>('/api/control/bugs')
      .then((result) => {
        if (active) setBugs(new Set(result.bugs));
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
    };
  }, []);

  if (error) {
    return <main className="incident-error" role="alert">Could not load bug-switch configuration: {error}</main>;
  }
  if (!bugs) return <main role="status">Loading cockpit configuration...</main>;
  return <BugSwitchesContext.Provider value={bugs}>{children}</BugSwitchesContext.Provider>;
}

export function useInjectedBug(kind: InjectedBugKind): boolean {
  const bugs = useContext(BugSwitchesContext);
  if (!bugs) throw new Error('bug-switch context is unavailable');
  return bugs.has(kind);
}
