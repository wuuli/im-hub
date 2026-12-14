export const apiVersion = 1

export function doctor({ platform }) {
  const ok = platform === 'win32'
  return [{ id: 'web_platform', item: '网页通道平台', ok, severity: 'warning',
    next: ok ? 'Windows 可用。' : '网页通道需要 Windows。' }]
}

export function start({ options, notify }) {
  if (options.receive) return notify('channel_degraded', 'unsupported')
}
