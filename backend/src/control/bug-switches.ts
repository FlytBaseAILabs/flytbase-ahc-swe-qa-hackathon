import { INJECTED_BUG_KINDS } from '@cockpit/protocol';
import type { InjectedBugKind } from '@cockpit/protocol';

export class BugSwitches {
  private readonly enabled = new Set<InjectedBugKind>();

  list(): InjectedBugKind[] {
    return INJECTED_BUG_KINDS.filter((kind) => this.enabled.has(kind));
  }

  isEnabled(kind: InjectedBugKind): boolean {
    return this.enabled.has(kind);
  }

  set(kind: InjectedBugKind, enabled: boolean): InjectedBugKind[] {
    if (enabled) this.enabled.add(kind);
    else this.enabled.delete(kind);
    return this.list();
  }

  clear(): InjectedBugKind[] {
    this.enabled.clear();
    return this.list();
  }
}
