import { createHash } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import { realpath } from 'node:fs/promises'
import type { Evidence, Reference, Role } from './protocol.js'
import { recallName } from './protocol.js'

// Narrow views of the events used from @deepseek-ai/dsh-session 0.3.0-rc.1.
export type Header = {id:string; cwd?:string; createdAt:number; origin?:string; parentSession?:string}
type Message = {source?:{kind:string; callId?:string}; content?:readonly Block[]; toolCallId?:string}
type Block = {type:string; text?:string; attachment?:{name?:string; id?:string}}
export type Event = {seq:number; time:number; type:string; surfaceOp?:unknown; data: Message & {
  message?:Message; interrupted?:boolean; name?:string; arguments?:string; callId?:string; cwd?:string; host?:unknown
}}
export type Snapshot = {session:Header; inheritedEventCount:number; events:readonly Event[]}

export class Notice extends Error {}
export function check(value:unknown, reason:string): asserts value {
  if (!value) throw new Notice(reason)
}
export const hash = (s:string) => createHash('sha256').update(s).digest('hex')
export const sourceId = (project:string, session:string) => hash(`${project}\0${session}`).slice(0,24)

export async function canonical(cwd?:string) {
  check(cwd && isAbsolute(cwd), '无法确定当前工作区，已停止访问。')
  return normalize(await realpath(cwd))
}

const mask = '[已脱敏]'
export function redact(text:string) {
  return text
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi,mask)
    .replace(/((?:authorization|proxy-authorization|cookie|set-cookie)["']?\s*[:=]\s*)[^\r\n]*/gi,`$1${mask}`)
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/.=_-]{6,}/gi,mask)
    .replace(/((?:api[ _-]?key|access[_-]?key|secret|token|password|passwd|pwd|private[_-]?key|密钥|密码|口令)["']?\s*[:=：]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;&}]+)/gi,`$1${mask}`)
    .replace(/(--(?:api-key|password|token|secret)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi,`$1${mask}`)
    .replace(/(\b\w{1,32}:\/\/)[^\s/@:]+:[^\s/@]+@/g,`$1${mask}@`)
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|AKIA[A-Z\d]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,mask)
}

function visible(message:Message) {
  let incomplete = false
  let text = ''
  for (const b of message.content ?? []) {
    if (b.type === 'text' && typeof b.text === 'string') text += b.text
    if (b.type === 'file' || b.type === 'image') {
      text += `\n[附件：${b.attachment?.name || b.type}，未复制原件]`
      incomplete = true
    }
  }
  return {text, incomplete}
}

export function extract(project:string, header:Header, event:Event, ignoredCalls:Set<string>): Evidence | null {
  const {seq,time,type,data} = event
  if (event.surfaceOp != null && event.surfaceOp !== 'append') return null
  let text = '', incomplete = false, role: Role
  if (type === 'tool/call') {
    if (data.name === recallName || data.name === 'memory_search' || data.name === 'memory_read') {
      if (data.callId) ignoredCalls.add(data.callId)
      return null
    }
    role = 'call'
    text = `${data.name ?? 'tool'}\n${data.arguments ?? ''}`
  } else {
    const message = type === 'user/message' ? data : data.message
    if (!message) return null
    if (type === 'user/message' && data.source?.kind === 'user') role = 'user'
    else if (type === 'user/message' && data.source?.kind === 'agent-message' && header.origin === 'subagent') role = 'delegate'
    else if (type === 'assistant/message') role = 'assistant'
    else if (type === 'tool/result') {
      if (ignoredCalls.delete(message.toolCallId ?? message.source?.callId ?? '')) return null
      role = 'result'
    } else return null
    ;({text,incomplete} = visible(message))
    incomplete ||= data.interrupted === true || (role === 'result' && /\btruncated\b|bytes omitted|已截断|输出省略/i.test(text))
  }
  if (!text.trim()) return null
  text = redact(text)
  const source = sourceId(project,header.id)
  return evidence(source,seq,time,role,text,incomplete)
}

export function evidence(source:string,seq:number,time:number,role:Role,text:string,incomplete=false):Evidence {
  const digest = hash(JSON.stringify([source,seq,time,role,text,incomplete]))
  return {source,seq,time,role,text,incomplete,digest,id:digest.slice(0,24)}
}

// Identical quotes may occur in different revisions of the same document.
export function locate(row:Evidence,ref:Reference):number {
  if(row.source!==ref.source || row.id!==ref.anchor || row.seq!==ref.seq || !ref.quote ||
    !Number.isSafeInteger(ref.line) || ref.line<1)return -1
  let start=0
  for(let i=1;i<ref.line;i++){
    start=row.text.indexOf('\n',start)+1
    if(!start)return -1
  }
  const at=row.text.indexOf(ref.quote,start)
  return at<0 || row.text.slice(start,at).includes('\n') ? -1 : at
}

export function collect(project:string, snapshot:Snapshot) {
  const ignored = new Set<string>()
  const rows:Evidence[] = []
  for (const e of snapshot.events) {
    if (e.seq < snapshot.inheritedEventCount) continue
    const row = extract(project,snapshot.session,e,ignored)
    if (row) rows.push(row)
  }
  return rows
}
