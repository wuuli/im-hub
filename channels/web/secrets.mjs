import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const protection = `
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Security
  $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
  $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
`

function transform(operation, input, invoke) {
  const script = protection + `
    $result = [Security.Cryptography.ProtectedData]::${operation}($bytes, $null, $scope)
    [Console]::Out.Write([Convert]::ToBase64String($result))
  `
  const systemRoot = process.env.SystemRoot ?? ''
  const executable = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { status, stdout } = invoke(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: input.toString('base64'), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, timeout: 15_000,
    env: { SystemRoot: systemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP }
  })
  if (status !== 0 || !stdout?.length) throw new Error()
  const encoded = stdout.toString('ascii')
  const result = Buffer.from(encoded, 'base64')
  if (!result.length || result.toString('base64') !== encoded) throw new Error()
  return result
}

export function validCredentials(value) {
  const { cookies, deviceId, csrf, appKey, appId, userId, region, savedAt } = value ?? {}
  const field = (text) => typeof text === 'string' && text.length > 0 && !/[\s;\p{Cc}]/u.test(text)
  return region === 'feishu' && Number.isSafeInteger(savedAt) && savedAt > 0 &&
    typeof userId === 'string' && /^[1-9]\d*$/.test(userId) && typeof appId === 'string' && /^\d+$/.test(appId) &&
    field(appKey) && field(deviceId) && field(csrf) && field(cookies?.session) &&
    cookies.passport_web_did === deviceId && cookies.swp_csrf_token === csrf &&
    Object.entries(cookies).every(([key, item]) => /^[\w.-]+$/.test(key) && field(item))
}

// Other platforms can supply the same read, write and remove interface.
export function credentialStore(root, { platform = process.platform, invoke = spawnSync } = {}) {
  const directory = join(root, 'web')
  const path = join(directory, 'session.dpapi')
  function requireWindows() {
    if (platform !== 'win32') throw new Error('unsupported')
  }
  return {
    read() {
      requireWindows()
      let encrypted
      try { encrypted = readFileSync(path) } catch (error) {
        if (error.code === 'ENOENT') return null
        throw new Error('storage')
      }
      try {
        const plain = transform('Unprotect', encrypted, invoke)
        try {
          const value = JSON.parse(plain.toString('utf8'))
          if (!validCredentials(value)) throw new Error()
          return value
        } finally { plain.fill(0) }
      } catch { throw new Error('storage') }
    },
    write(value) {
      requireWindows()
      if (!validCredentials(value)) throw new Error('storage')
      const plain = Buffer.from(JSON.stringify(value))
      const temporary = join(directory, `${randomUUID()}.tmp`)
      try {
        const encrypted = transform('Protect', plain, invoke)
        mkdirSync(directory, { recursive: true })
        writeFileSync(temporary, encrypted, { flag: 'wx', mode: 0o600, flush: true })
        renameSync(temporary, path)
      } catch { throw new Error('storage') } finally {
        plain.fill(0)
        rmSync(temporary, { force: true })
      }
    },
    remove() {
      requireWindows()
      rmSync(path, { force: true })
    }
  }
}
