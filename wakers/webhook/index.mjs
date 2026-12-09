import { deliveryResult } from '../../message.mjs'
import { DEFAULT_POST_TIMEOUT_MS } from '../../config.mjs'
import { parseWebhook } from '../../routes.mjs'

const DEFINITE_CONNECT_FAILURES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])

function retryDelay(header, now) {
  if (!header) return 0
  const seconds = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now
  return Math.max(0, seconds || 0)
}

export function createWebhook(url, signal, fetcher = fetch, now = Date.now, timeout = DEFAULT_POST_TIMEOUT_MS) {
  return async (payload) => {
    signal.throwIfAborted()
    try {
      const result = await fetcher(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)])
      })
      result.body?.cancel().catch(() => {})
      return {
        ok: result.ok,
        reason: `HTTP ${result.status}`,
        retry: result.status === 429,
        ...(result.status === 408 || result.status >= 500 ? { ambiguous: true } : {}),
        retryDelay: retryDelay(result.headers.get('retry-after'), now())
      }
    } catch (error) {
      signal.throwIfAborted()
      const rejected = DEFINITE_CONNECT_FAILURES.has(error?.cause?.code)
      return {
        ok: false, retry: rejected, ambiguous: !rejected,
        reason: rejected ? '连接未建立' : '连接中断或超时，结果待确认'
      }
    }
  }
}

export const checkWebhookTarget = (route) => route.error ?? (parseWebhook(route.webhookUrl?.href ?? route.webhookUrl) ? undefined : '请填入 Orca 复制的 HTTPS 地址。')

export function webhookWaker(post, readHistory) {
  return { id: 'webhook', capabilities: { batch_max: 50, carries_body: false, receipt: false, verify: true },
    check: checkWebhookTarget,
    async deliver({ payload }) { return deliveryResult(await post(payload)) },
    verify: ({ automationId }, since) => readHistory(automationId, since) }
}
