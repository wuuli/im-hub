import { readOrca, OrcaReadError } from '../orca-read.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { InputError } from '../../config.mjs'
import { isAutomationId } from '../../routes.mjs'

const execute = promisify(execFile)
const baseArgs = ['--environment', 'local', '--json']
const problems = {
  closed_chat: '固定会话已关闭，请建立新会话并重新登记。',
  failed: 'Orca 运行失败，待取件已保留，将退避重试。',
  unclaimed: '已叫醒 3 次，待取件仍未领取。请检查固定会话中的自动化提示词。'
}
export const subscriptionProblem = (code) => problems[code] ?? problems.failed

function readReply(stdout) {
  try { return JSON.parse(stdout) } catch { return null }
}

function failureKind(error) {
  const text = typeof error === 'string' ? error : JSON.stringify(error ?? '')
  return /(?:\b(?:chat|conversation|session)\b.{0,90}\bclosed\b|\bclosed\b.{0,50}\b(?:chat|conversation|session)\b|\bhas no chat chat:[0-9a-f-]+ that takes mail\b|会话已关闭)/i.test(text)
    ? 'closed_chat' : 'failed'
}

export function createSubscriptionOrca({ entry, signal, invoke = execute }) {
  const backgroundEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^ORCA_/i.test(key)))
  async function call(args, background = true) {
    try {
      const { stdout } = await invoke(entry, [...args, ...baseArgs], {
        env: background ? backgroundEnv : process.env, signal, timeout: 25_000, windowsHide: true,
        maxBuffer: 4 * 1024 * 1024
      })
      const reply = readReply(stdout)
      return { ok: true, result: reply?.result }
    } catch (error) {
      signal.throwIfAborted()
      return { ok: false, problem: failureKind(readReply(error.stdout)?.error ?? error.stderr) }
    }
  }

  return {
    async identify(selector) {
      const explicit = selector ? ['--bot', selector] : []
      const { result: containingChat } = await call(['bot', 'chats', ...explicit], false)
      if (!containingChat?.bot) throw new InputError('请在 bot 自己的会话中运行，或用 --bot 指定代办对象。')
      const { result } = await call(['bot', 'list'], false)
      const bot = result?.bots?.find(({ name, id }) => id === containingChat.bot || name === containingChat.bot)
      if (!isAutomationId(bot?.id)) throw new InputError('未能确认本机 Orca bot。')
      return { id: bot.id, name: bot.name, chats: containingChat.chats }
    },
    async checkRegistration(bot, automationId) {
      let result
      try {
        result = await readOrca(entry, ['automations', 'show', automationId, ...baseArgs], {
          env: backgroundEnv, signal, timeout: 25_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024
        }, invoke)
      } catch (error) {
        if (!(error instanceof OrcaReadError)) throw error
        throw new InputError(`查询 Orca 自动化失败（${error.message}）。`)
      }
      const automation = result?.automation ?? result
      if (automation?.id !== automationId || automation.bot?.botId !== bot.id) {
        throw new InputError('自动化必须存在且属于登记的 bot。')
      }
      const sessionId = automation.bot.chat?.sessionId
      if (automation.bot.runsIn !== 'chat' || !isAutomationId(sessionId) ||
        !bot.chats?.some(({ id, closed }) => id === sessionId && !closed)) {
        throw new InputError('请用 --runs-in chat:<id> 指定该 bot 的一个可用固定会话。')
      }
      return sessionId
    },
    async run(automationId) {
      const { ok, result, problem } = await call(['automations', 'run', automationId])
      if (!ok) return { problem }
      const id = result?.run?.id ?? result?.id ?? result?.runId
      return { accepted: true, runId: isAutomationId(id) ? id : null }
    },
    async inspect(automationId, runId) {
      const { result } = await call(['automations', 'runs', '--id', automationId, '--limit', '20'])
      const run = result?.runs?.find(({ id }) => id === runId)
      if (run?.status === 'completed') return { finished: true }
      if (['failed', 'cancelled', 'canceled'].includes(run?.status)) {
        return { problem: failureKind(run.error ?? run.message ?? run) }
      }
      return {}
    }
  }
}

export function inboxWaker(orca) {
  return { id: 'orca-inbox', capabilities: { batch_max: null, carries_body: false, receipt: true, verify: true },
    check: ({ bot, automationId }) => orca.checkRegistration(bot, automationId),
    async deliver({ automationId }) {
      const { accepted, runId, problem } = await orca.run(automationId)
      return accepted ? { ok: true, receipt: { runId } } : { ok: false, retryable: true, ambiguous: false, reason: problem }
    },
    verify: (job) => orca.inspect(job.automation_id, job.run_id) }
}
