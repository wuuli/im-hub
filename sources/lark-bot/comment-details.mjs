// Reads what a document comment notice leaves out, as the bot and read-only: the document title and
// link, the comment's quoted text, the reply text and the author's name. Each part that cannot be
// read is left out and named in `problems`, so the delivery can still go out with IDs and a link.
import { LarkError } from '../lark-cli/lark.mjs'
import { isoTime } from '../lark-cli/events.mjs'

const NAME_TTL_MS = 6 * 60 * 60_000
const NAME_RETRY_MS = 10 * 60_000
const REPLY_PAGES = 10
const MAX_MENTION_NAMES = 5
const path = (value) => encodeURIComponent(value)

export const PROBLEMS = {
  wiki: '知识库节点解析失败（机器人可能没有该文档的阅读权限）。',
  meta: '文档标题和链接读取失败（机器人可能没有该文档的阅读权限）。',
  comment: '评论正文读取失败（机器人可能没有该文档的阅读权限，或评论已删除）。',
  reply: '评论串里没有找到这条回复（可能已删除）。',
  name: '评论人姓名读取失败（可能不在应用通讯录范围内），以 open_id 代替。'
}

const replyFields = '{reply_id, user_id, create_time, elements: [(.content.elements // [])[] | ' +
  '{type, text: .text_run.text, url: .docs_link.url, user: .person.user_id}]}'

function data(reply, lark) {
  if (reply?.ok !== true || reply.identity !== lark.identity || !reply.data || typeof reply.data !== 'object') {
    throw new LarkError('飞书未返回完整的文档评论信息。', 'invalid')
  }
  return reply.data
}

export function createCommentReader(lark, { now = Date.now } = {}) {
  const names = new Map()

  async function userName(openId, signal) {
    const cached = names.get(openId)
    if (cached && cached.until > now()) return cached.name
    let name = null
    try {
      const reply = await lark.query('contact.user', 'GET', `/open-apis/contact/v3/users/${path(openId)}`,
        { params: { user_id_type: 'open_id' }, jq: '{ok, identity, data: {name: .data.user.name}}' }, signal)
      const value = data(reply, lark).name
      if (typeof value === 'string' && value.trim()) name = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 80)
    } catch (error) {
      if (!(error instanceof LarkError)) throw error
    }
    for (const [key, { until }] of names) if (until <= now()) names.delete(key)
    names.set(openId, { name, until: now() + (name ? NAME_TTL_MS : NAME_RETRY_MS) })
    return name
  }

  // Comments live on the document a wiki node points to.
  async function target(event, signal) {
    if (event.file_type !== 'wiki') return { token: event.file_token, type: event.file_type }
    const reply = await lark.query('wiki.node', 'GET', '/open-apis/wiki/v2/spaces/get_node', {
      params: { token: event.file_token, obj_type: 'wiki' }, jq: '{ok, identity, data: (.data.node // {} | {obj_token, obj_type})}'
    }, signal)
    const { obj_token: token, obj_type: type } = data(reply, lark)
    if (typeof token !== 'string' || !token || typeof type !== 'string' || !type) {
      throw new LarkError('飞书未返回知识库节点对应的文档。', 'invalid')
    }
    return { token, type }
  }

  async function meta(event, signal) {
    const reply = await lark.query('drive.meta', 'POST', '/open-apis/drive/v1/metas/batch_query', {
      data: { request_docs: [{ doc_token: event.file_token, doc_type: event.file_type }], with_url: true },
      jq: '{ok, identity, data: {metas: [(.data.metas // [])[] | {title, url}]}}'
    }, signal)
    const found = data(reply, lark).metas?.[0]
    const url = typeof found?.url === 'string' && URL.parse(found.url)
    if (!found || (typeof found.title !== 'string' && !url)) throw new LarkError('飞书未返回文档信息。', 'invalid')
    return { title: typeof found.title === 'string' ? found.title : null, url: url?.protocol === 'https:' ? url.href : null }
  }

  async function findReply(doc, event, signal) {
    const reply = await lark.query('drive.comment', 'POST', `/open-apis/drive/v1/files/${path(doc.token)}/comments/batch_query`, {
      params: { file_type: doc.type, user_id_type: 'open_id' }, data: { comment_ids: [event.comment_id] },
      jq: `{ok, identity, data: {items: [(.data.items // [])[] | {comment_id, quote, is_whole, replies: [(.reply_list.replies // [])[] | ${replyFields}]}]}}`
    }, signal)
    const comment = data(reply, lark).items?.find(({ comment_id: id }) => id === event.comment_id)
    if (!comment) throw new LarkError('飞书未返回这条评论。', 'invalid')
    const found = { quote: typeof comment.quote === 'string' ? comment.quote : null, whole: comment.is_whole === true }
    const inline = Array.isArray(comment.replies) && comment.replies.find(({ reply_id: id }) => id === event.reply_id)
    if (inline) return { ...found, reply: inline }
    // A comment card may hold only some replies; page through the thread for the one in the notice.
    let pageToken
    for (let page = 0; page < REPLY_PAGES; page += 1) {
      const list = await lark.query('drive.replies', 'GET',
        `/open-apis/drive/v1/files/${path(doc.token)}/comments/${path(event.comment_id)}/replies`, {
          params: { file_type: doc.type, user_id_type: 'open_id', page_size: 100, ...(pageToken && { page_token: pageToken }) },
          jq: `{ok, identity, data: {items: [(.data.items // [])[] | ${replyFields}], has_more, page_token}}`
        }, signal)
      const { items, has_more: more, page_token: next } = data(list, lark)
      const match = Array.isArray(items) && items.find(({ reply_id: id }) => id === event.reply_id)
      if (match) return { ...found, reply: match }
      if (more !== true || typeof next !== 'string' || !next || next === pageToken) break
      pageToken = next
    }
    return found
  }

  async function text(elements, botId, signal) {
    const people = [...new Set(elements.filter(({ type, user }) => type === 'person' && user && user !== botId)
      .map(({ user }) => user))].slice(0, MAX_MENTION_NAMES)
    const known = new Map(await Promise.all(people.map(async (id) => [id, await userName(id, signal)])))
    return elements.map(({ type, text: value, url, user }) => {
      if (type === 'text_run') return typeof value === 'string' ? value : ''
      if (type === 'docs_link') return typeof url === 'string' ? url : ''
      if (type === 'person') return user === botId ? '@机器人' : `@${known.get(user) ?? user ?? '飞书用户'}`
      return ''
    }).join('')
  }

  // Returns { title, url, quote, whole, text, time, author: { id, name }, problems }.
  return async function readComment(event, botId, signal) {
    const problems = []
    const attempt = async (problem, work) => {
      try { return await work() } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof LarkError)) throw error
        problems.push(PROBLEMS[problem])
      }
    }
    const [doc, info, name] = await Promise.all([
      attempt('wiki', () => target(event, signal)),
      attempt('meta', () => meta(event, signal)),
      userName(event.sender_open_id, signal)
    ])
    const found = doc && await attempt('comment', () => findReply(doc, event, signal))
    if (found && !found.reply) problems.push(PROBLEMS.reply)
    if (!name) problems.push(PROBLEMS.name)
    const reply = found?.reply
    const created = Number(reply?.create_time)
    return {
      title: info?.title ?? null, url: info?.url ?? null, quote: found?.quote ?? null, whole: found?.whole ?? false,
      text: reply && Array.isArray(reply.elements) ? await text(reply.elements, botId, signal) : null,
      time: Number.isSafeInteger(created) && created > 0 ? isoTime(created < 1e12 ? created * 1000 : created) : event.time,
      author: { id: event.sender_open_id, name }, problems
    }
  }
}
