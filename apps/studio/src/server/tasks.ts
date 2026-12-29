/**
 * SSE 事件总线与构建任务队列（studio-http.md §4、ARCHITECTURE.md §11.3）。
 *
 * EventHub：所有 `/api/events` 连接都在这里登记，事件一条不落广播出去；断开的
 * 连接由 `close` 事件自己摘除。心跳用注释行（`: ping`）——它是 SSE 里「连接还活着」
 * 的标准写法，客户端收不到任何事件字段。
 *
 * TaskRunner：重活不占请求线程。`POST /api/build` 只发一个 taskId（202）就返回，
 * 真正的构建在提交后排着队跑；同一时刻最多一个构建（不排队、不抢占，与 `.lock`
 * 的 G2-12 口径一致），后来的请求直接拿到 `locked`。
 */

import type { ServerResponse } from 'node:http';

import type { StudioEvent, TaskStatusPayload } from './types.js';

const HEARTBEAT_MS = 15_000;
const MAX_SSE_CLIENTS = 64;
const MAX_SSE_BUFFER_BYTES = 256 * 1024;
const MAX_RETAINED_TASKS = 64;

export interface SseClientMeta {
  readonly sid?: string;
}

export interface EventHubOptions {
  readonly onHeartbeat?: () => void;
}

export class EventHub {
  private readonly clients = new Map<ServerResponse, SseClientMeta>();
  private heartbeat: NodeJS.Timeout | null = null;
  private readonly onHeartbeat: (() => void) | undefined;

  constructor(options?: EventHubOptions) {
    this.onHeartbeat = options?.onHeartbeat;
  }

  /** 当前连接数（测试用来等订阅生效）。 */
  get size(): number {
    return this.clients.size;
  }

  get isFull(): boolean {
    return this.clients.size >= MAX_SSE_CLIENTS;
  }

  /** 响应头已由路由写好；这里只登记并挂断开清理。 */
  add(res: ServerResponse, meta: SseClientMeta = {}): boolean {
    if (res.destroyed || res.writableEnded) {
      return false;
    }
    if (this.clients.size >= MAX_SSE_CLIENTS) {
      return false;
    }
    res.on('error', () => {
      this.remove(res);
    });
    res.on('close', () => {
      this.remove(res);
    });
    this.clients.set(res, meta);
    if (this.heartbeat === null) {
      this.heartbeat = setInterval(() => this.ping(), HEARTBEAT_MS);
      this.heartbeat.unref();
    }
    return true;
  }

  broadcast(event: StudioEvent): void {
    const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of [...this.clients.keys()]) {
      if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BUFFER_BYTES) {
        this.remove(res);
        if (!res.destroyed) {
          res.destroy();
        }
        continue;
      }
      try {
        res.write(frame);
      } catch {
        this.remove(res);
      }
    }
  }

  /** 断开指定 sid 的全部 SSE 连接（登出时立即生效）。 */
  closeBySid(sid: string): number {
    let closed = 0;
    for (const [res, meta] of [...this.clients.entries()]) {
      if (meta.sid === sid) {
        this.teardownClient(res);
        closed += 1;
      }
    }
    return closed;
  }

  /** 断开除 exceptSid 外全部带会话标识的 SSE 连接（改密/外部重置口令时生效）。 */
  closeAllAuthenticated(exceptSid?: string): number {
    let closed = 0;
    for (const [res, meta] of [...this.clients.entries()]) {
      if (meta.sid !== undefined && meta.sid !== exceptSid) {
        this.teardownClient(res);
        closed += 1;
      }
    }
    return closed;
  }

  /** 对账当前有效会话集合，关闭已吊销/过期的 SSE 连接。 */
  syncActiveSessions(activeSids: ReadonlySet<string>): number {
    let closed = 0;
    for (const [res, meta] of [...this.clients.entries()]) {
      if (meta.sid !== undefined && !activeSids.has(meta.sid)) {
        this.teardownClient(res);
        closed += 1;
      }
    }
    return closed;
  }

  /** 关服务时用：断开所有订阅者并停掉心跳。 */
  closeAll(): void {
    if (this.heartbeat !== null) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    for (const res of [...this.clients.keys()]) {
      res.destroy();
    }
    this.clients.clear();
  }

  private teardownClient(res: ServerResponse): void {
    this.remove(res);
    if (res.destroyed) {
      return;
    }
    if (res.writableLength > 0 || res.writableEnded) {
      res.destroy();
      return;
    }
    try {
      res.end();
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          res.destroy();
        }
      }, 100);
      timer.unref();
    } catch {
      res.destroy();
    }
  }

  private ping(): void {
    this.onHeartbeat?.();
    for (const res of [...this.clients.keys()]) {
      if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BUFFER_BYTES) {
        this.remove(res);
        if (!res.destroyed) {
          res.destroy();
        }
        continue;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        this.remove(res);
      }
    }
  }

  private remove(res: ServerResponse): void {
    this.clients.delete(res);
    if (this.heartbeat !== null && this.clients.size === 0) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }
}

/**
 * 构建任务的执行结果：成功带 buildId / 语言 / 产物目录；失败只带 errorKind。
 *
 * `publish: true` 是 Wave 5 的发布任务标记（`POST /api/publish`）：发布写的是正式目录
 * `dist/<locale>/`，不动 `.preview/`，所以结束帧**不发** `preview.ready`——那一条的
 * 语义是「预览产物可刷新」（studio-http.md §4），发了会让界面白刷一次 iframe。
 */
export type BuildExecution =
  | {
      readonly ok: true;
      readonly buildId: string;
      readonly locales: readonly string[];
      readonly artifacts: readonly string[];
      readonly publish?: boolean;
    }
  | {
      readonly ok: false;
      readonly errorKind: string;
      readonly publish?: boolean;
      readonly diagnostics?: readonly unknown[];
      readonly reason?: string;
      readonly stderrTail?: string;
      readonly lock?: unknown;
    };

/** 执行槽里正在跑的任务种类（同槽互斥是产品口径：构建、发布与同步都独占 dist）。 */
export type TaskKind = 'build' | 'publish' | 'deploy-sync';

export class TaskRunner {
  private busy = false;
  private active: TaskKind | null = null;
  private readonly history = new Map<string, TaskStatusPayload>();

  constructor(private readonly hub: EventHub) {}

  get isBusy(): boolean {
    return this.busy;
  }

  /** 正在跑的任务种类；空闲为 `null`（`/api/publish` 的并发拒绝按这个分流）。 */
  get runningKind(): TaskKind | null {
    return this.active;
  }

  /** 查询最近运行中或已结束任务的状态快照（供 `GET /api/tasks/:taskId` 断线对账）。 */
  getTaskStatus(taskId: string): TaskStatusPayload | null {
    return this.history.get(taskId) ?? null;
  }

  private recordTask(record: TaskStatusPayload): void {
    this.history.delete(record.taskId);
    this.history.set(record.taskId, record);
    while (this.history.size > MAX_RETAINED_TASKS) {
      const oldest = this.history.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.history.delete(oldest);
    }
  }

  /**
   * 提交一个构建/发布任务。忙时返回 `false`（调用方按种类决定回 locked 还是 precondition），
   * 否则立刻返回并后台执行。
   *
   * 进度是**阶段性**的（studio-http.md §4）：排队 → 前置检查 → 写完 → 结束。
   * 更细的逐语言进度需要 `runBuild` / `runPublish` 暴露进度钩子，当前没有——不编造进度。
   */
  submit(
    taskId: string,
    total: number,
    kind: TaskKind,
    execute: () => Promise<BuildExecution>,
  ): boolean {
    if (this.busy) {
      return false;
    }
    this.busy = true;
    this.active = kind;
    this.recordTask({
      taskId,
      kind,
      status: 'queued',
      phase: 'queued',
      done: 0,
      total,
      buildId: null,
    });
    this.hub.broadcast({ type: 'task.progress', taskId, phase: 'queued', done: 0, total });
    void (async () => {
      try {
        this.recordTask({
          taskId,
          kind,
          status: 'running',
          phase: 'precheck',
          done: 0,
          total,
          buildId: null,
        });
        this.hub.broadcast({ type: 'task.progress', taskId, phase: 'precheck', done: 0, total });
        const outcome = await execute();
        if (outcome.ok) {
          this.recordTask({
            taskId,
            kind,
            status: 'done',
            phase: 'write',
            done: total,
            total,
            ok: true,
            buildId: outcome.buildId,
            artifacts: [...outcome.artifacts],
          });
          this.hub.broadcast({
            type: 'task.progress',
            taskId,
            phase: 'write',
            done: total,
            total,
          });
          this.hub.broadcast({
            type: 'task.done',
            taskId,
            ok: true,
            artifacts: [...outcome.artifacts],
          });
          if (outcome.publish !== true) {
            this.hub.broadcast({
              type: 'preview.ready',
              buildId: outcome.buildId,
              locales: [...outcome.locales],
            });
          }
        } else {
          this.recordTask({
            taskId,
            kind,
            status: 'failed',
            phase: 'precheck',
            done: 0,
            total,
            ok: false,
            errorKind: outcome.errorKind,
            buildId: null,
            ...(outcome.diagnostics === undefined ? {} : { diagnostics: outcome.diagnostics }),
            ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
            ...(outcome.stderrTail === undefined ? {} : { stderrTail: outcome.stderrTail }),
            ...(outcome.lock === undefined ? {} : { lock: outcome.lock }),
          });
          this.hub.broadcast({
            type: 'task.done',
            taskId,
            ok: false,
            errorKind: outcome.errorKind,
            ...(outcome.diagnostics === undefined ? {} : { diagnostics: outcome.diagnostics }),
            ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
            ...(outcome.stderrTail === undefined ? {} : { stderrTail: outcome.stderrTail }),
            ...(outcome.lock === undefined ? {} : { lock: outcome.lock }),
          });
        }
      } catch (error) {
        // execute 里不该抛（runBuild/runPublish 自己返回值化失败）；抛了就是程序 bug（§3.4 internal）。
        const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
        process.stderr.write(`light-studio: 后台任务 ${kind}/${taskId} 未捕获异常：${detail}\n`);
        const stderrTail = error instanceof Error ? error.message : String(error);
        this.recordTask({
          taskId,
          kind,
          status: 'failed',
          phase: 'precheck',
          done: 0,
          total,
          ok: false,
          errorKind: 'internal',
          buildId: null,
          stderrTail,
        });
        this.hub.broadcast({
          type: 'task.done',
          taskId,
          ok: false,
          errorKind: 'internal',
          stderrTail,
        });
      } finally {
        this.busy = false;
        this.active = null;
      }
    })();
    return true;
  }

  /**
   * 提交通用后台任务（如第 2 期多平台同步上线），复用与 build/publish 同一独占锁与 SSE 通道。
   * 不会发送 `preview.ready`。
   */
  submitCustom(
    taskId: string,
    kind: TaskKind,
    execute: (report: (phase: string, done: number, total: number) => void) => Promise<{
      readonly ok: boolean;
      readonly artifacts?: readonly string[];
      readonly errorKind?: string;
      readonly reason?: string;
      readonly stderrTail?: string;
    }>,
  ): boolean {
    if (this.busy) {
      return false;
    }
    this.busy = true;
    this.active = kind;
    this.recordTask({
      taskId,
      kind,
      status: 'queued',
      phase: 'queued',
      done: 0,
      total: 1,
      buildId: null,
    });
    this.hub.broadcast({ type: 'task.progress', taskId, phase: 'queued', done: 0, total: 1 });
    const report = (phase: string, done: number, total: number): void => {
      this.recordTask({
        taskId,
        kind,
        status: 'running',
        phase,
        done,
        total,
        buildId: null,
      });
      this.hub.broadcast({ type: 'task.progress', taskId, phase, done, total });
    };
    void (async () => {
      try {
        const outcome = await execute(report);
        if (outcome.ok) {
          this.recordTask({
            taskId,
            kind,
            status: 'done',
            done: 1,
            total: 1,
            ok: true,
            buildId: null,
            artifacts: [...(outcome.artifacts ?? [])],
          });
          this.hub.broadcast({
            type: 'task.done',
            taskId,
            ok: true,
            artifacts: [...(outcome.artifacts ?? [])],
          });
        } else {
          const errorKind = outcome.errorKind ?? 'env';
          this.recordTask({
            taskId,
            kind,
            status: 'failed',
            ok: false,
            errorKind,
            buildId: null,
            ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
            ...(outcome.stderrTail === undefined ? {} : { stderrTail: outcome.stderrTail }),
          });
          this.hub.broadcast({
            type: 'task.done',
            taskId,
            ok: false,
            errorKind,
            ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
            ...(outcome.stderrTail === undefined ? {} : { stderrTail: outcome.stderrTail }),
          });
        }
      } catch (error) {
        const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
        process.stderr.write(`light-studio: 后台任务 ${kind}/${taskId} 未捕获异常：${detail}\n`);
        const stderrTail = error instanceof Error ? error.message : String(error);
        this.recordTask({
          taskId,
          kind,
          status: 'failed',
          ok: false,
          errorKind: 'internal',
          buildId: null,
          stderrTail,
        });
        this.hub.broadcast({
          type: 'task.done',
          taskId,
          ok: false,
          errorKind: 'internal',
          stderrTail,
        });
      } finally {
        this.busy = false;
        this.active = null;
      }
    })();
    return true;
  }
}
