import { ApiError, type ConditionalData } from '../api.js';

export interface ResearchFeedState { runId: string; status: string; revision: number; connected: boolean; visible: boolean; online: boolean }
const terminal = (status: string) => ['succeeded','failed','cancelled','needs_reconciliation'].includes(status);

/** 单视图单请求；活动 SSE 通知合并，断线才用条件请求轮询。内容只留在挂载面板，不跨任务或账号缓存。 */
export class ResearchFeed<T> {
  private state?: ResearchFeedState;
  private flight?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private tag: string | null = null;
  private dirty = false;
  private blocked = false;
  private closed = false;
  private failures = 0;
  private earliest = 0;

  constructor(private readonly options: {
    read: (id: string, tag: string | null, signal: AbortSignal) => Promise<ConditionalData<T>>;
    replace: (value: T | null) => void;
    error: (failure: unknown | null) => void;
    coalesceMs?: number;
    fallbackMs?: number;
    retryMs?: number;
  }) {}

  update(state: ResearchFeedState): void {
    if (this.closed) return;
    const prev = this.state;
    this.state = state;
    if (prev?.runId !== state.runId) {
      this.cancelRead();
      this.tag = null;
      this.blocked = false;
      this.failures = 0;
      this.earliest = 0;
      this.options.replace(null);
      this.options.error(null);
    }
    if (!state.visible || !state.online) {
      this.dirty = true;
      this.cancelRead();
    } else if (!prev || prev.runId !== state.runId || !prev.visible || !prev.online
      || prev.status !== state.status || prev.revision !== state.revision || (!prev.connected && state.connected)) {
      this.dirty = true;
      if (prev && (prev.status !== state.status || (!prev.connected && state.connected))) this.earliest = 0;
    }
    this.plan();
  }

  /** 手动重试或当前面板本地提交成功。 */
  refresh(): void {
    if (this.closed) return;
    this.dirty = true;
    this.blocked = false;
    this.failures = 0;
    this.earliest = 0;
    this.plan();
  }

  dispose(): void {
    this.closed = true;
    this.cancelRead();
    this.state = undefined;
    this.tag = null;
  }

  private cancelRead(): void {
    this.flight?.abort();
    this.flight = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private plan(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const state = this.state;
    if (this.closed || this.blocked || !state?.visible || !state.online || this.flight) return;
    if (!this.dirty && (terminal(state.status) || state.connected)) return;
    const delay = this.dirty ? (this.options.coalesceMs ?? 80) : (this.options.fallbackMs ?? 6_000);
    this.timer = setTimeout(() => { this.timer = undefined; void this.load(); }, Math.max(delay, this.earliest - Date.now()));
  }

  private async load(): Promise<void> {
    const state = this.state;
    if (this.closed || this.blocked || !state?.visible || !state.online || this.flight) return;
    const controller = new AbortController();
    this.flight = controller;
    this.dirty = false;
    try {
      const result = await this.options.read(state.runId, this.tag, controller.signal);
      if (this.flight !== controller || controller.signal.aborted) return;
      if (!result.notModified) {
        this.tag = result.etag;
        this.options.replace(result.data);
      }
      this.failures = 0;
      this.earliest = Date.now() + (this.options.coalesceMs ?? 80);
      this.options.error(null);
    } catch (error) {
      if (this.flight !== controller || controller.signal.aborted) return;
      const denied = error instanceof ApiError && [401,403,404].includes(error.status);
      if (denied) {
        this.blocked = true;
        this.tag = null;
        this.options.replace(null);
      } else {
        this.failures++;
        this.dirty = !terminal(this.state?.status ?? '') || this.failures < 2;
        this.earliest = Date.now() + Math.min(30_000, (this.options.retryMs ?? 2_000) * 2 ** Math.min(4, this.failures - 1));
      }
      this.options.error(error);
    } finally {
      if (this.flight === controller) {
        this.flight = undefined;
        this.plan();
      }
    }
  }
}
