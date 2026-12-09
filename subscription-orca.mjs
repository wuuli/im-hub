export * from './wakers/orca-inbox/index.mjs'
import { inboxWaker } from './wakers/orca-inbox/index.mjs'
import { MAX_WAKES } from './subscriptions.mjs'

export async function wakeSubscriptions(store, orca, now = Date.now) {
  const waker = inboxWaker(orca)
  for (const { bot_id: botId } of store.due(now())) {
    const job = store.claim(botId, now())
    if (!job) continue
    const { problem, finished } = job.run_id ? await waker.verify(job) : {}
    if (problem) store.finish(job, now(), { problem })
    else if (job.receipt_due > now()) store.finish(job, now(), { waiting: true, observe: !finished && Boolean(job.run_id) })
    else if (job.wakes >= MAX_WAKES) store.finish(job, now())
    else {
      const result = await waker.deliver({ route: botId, automationId: job.automation_id, messages: [], context: null })
      store.finish(job, now(), result.ok ? { accepted: true, ...result.receipt } : { problem: result.reason })
    }
  }
}
