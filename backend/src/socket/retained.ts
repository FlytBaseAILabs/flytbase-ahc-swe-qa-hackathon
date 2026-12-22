interface Saved {
  payload: unknown;
  at: number;/**time it reached the server */
}

export class RetainedStore {
  private byTopic=new Map<string, Saved>();

  set(topic: string, payload: unknown): void {
    this.byTopic.set(topic, { payload, at: Date.now() });
  }

  get(topic: string): Saved | undefined {
    return this.byTopic.get(topic);
  }

  clear(): void {
    this.byTopic.clear();
  }
}
