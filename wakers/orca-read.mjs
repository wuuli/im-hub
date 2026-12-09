// Used only for read-only CLI calls. A complete response can arrive long before
// the client exits. Never infer acceptance of a send from a killed process.
function parse(text) {
  try { return JSON.parse(text) } catch { return null }
}

export async function readOrca(entry, args, options, invoke) {
  let reply
  let failure
  try {
    const { stdout } = await invoke(entry, args, options)
    reply = parse(stdout)
  } catch (error) {
    options.signal.throwIfAborted()
    failure = error
    reply = parse(error.stdout) ?? parse(error.stderr)
  }
  const timeout = failure?.killed === true && failure.signal === 'SIGTERM' && failure.code == null
  if ((!failure || timeout) && reply?.ok === true && reply.result && typeof reply.result === 'object') return reply.result
  const code = reply?.error?.code
  // Commands and free-form error text can contain message bodies and credentials.
  const known = ['runtime_unavailable', 'runtime_timeout', 'runtime_access_denied', 'permission_denied',
    'not_found', 'bot_not_found', 'invalid_argument', 'unauthorized']
  const reasons = []
  if (known.includes(code)) reasons.push(code)
  if (timeout) reasons.push(`等待 ${options.timeout} 毫秒后超时`)
  else if (Number.isInteger(failure?.code)) reasons.push(`退出码 ${failure.code}`)
  else if (['ENOENT', 'EACCES', 'EPERM', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(failure?.code)) reasons.push(failure.code)
  else if (['SIGKILL', 'SIGTERM', 'SIGINT'].includes(failure?.signal)) reasons.push(failure.signal)
  if (!reasons.length) reasons.push('未取得有效的 Orca JSON 响应')
  throw new OrcaReadError(reasons.join('，'))
}

export class OrcaReadError extends Error {}
