/**
 * 统一的会话过期响应判定与 `psb:session-expired` 通知助手。
 * 供主客户端、SSE 流与所有辅助客户端复用，避免各处判断条件分叉。
 */

const SESSION_EXPIRED_EVENT = 'psb:session-expired';

interface MaybeSessionExpiredBody {
  readonly ok?: unknown;
  readonly errorKind?: unknown;
  readonly reason?: unknown;
  readonly precondition?: { readonly reason?: unknown } | null;
}

export function isSessionExpiredBody(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) {
    return false;
  }
  const candidate = body as MaybeSessionExpiredBody;
  if (candidate.ok !== false || candidate.errorKind !== 'precondition') {
    return false;
  }
  return candidate.precondition?.reason === 'session' || candidate.reason === 'session';
}

export function emitIfSessionExpired(status: number, body: unknown): boolean {
  if (
    status !== 401 ||
    typeof window === 'undefined' ||
    typeof body !== 'object' ||
    body === null
  ) {
    return false;
  }
  const candidate = body as MaybeSessionExpiredBody;
  if (candidate.ok === true) {
    return false;
  }
  if (candidate.errorKind !== undefined && candidate.errorKind !== 'precondition') {
    return false;
  }
  const reason = candidate.precondition?.reason ?? candidate.reason;
  if (reason !== 'session') {
    return false;
  }
  window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT));
  return true;
}

export function readStoredTokenSafely(storageKey: string): string | undefined {
  if (typeof sessionStorage === 'undefined') {
    return undefined;
  }
  try {
    return sessionStorage.getItem(storageKey) ?? undefined;
  } catch {
    return undefined;
  }
}
