export class RetainedStore {
  private byTopic = new Map<string, unknown>();
  private timestamps = new Map<string, number>();

  set(topic: string, payload: unknown): void {
    this.byTopic.set(topic, payload);
    this.timestamps.set(topic, Date.now());
  }

  get(topic: string): unknown {
    return this.byTopic.get(topic);
  }

  getTimestamp(topic: string): number | undefined {
    return this.timestamps.get(topic);
  }

  clear(): void {
    this.byTopic.clear();
    this.timestamps.clear();
  }
}
