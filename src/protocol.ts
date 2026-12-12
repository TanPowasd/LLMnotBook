export const channel = '/llmnotbook'
export const plugin = 'dsh-llmnotbook'
export const citationPattern = /^\[([a-f0-9]{24})#(\d{1,16}) · ([a-f0-9]{24})(?::L([1-9]\d{0,9}))?\]/
export function citation(row: Pick<Evidence,'source'|'seq'|'id'>, line?: number) {
  return `[${row.source}#${row.seq} · ${row.id}${line?`:L${line}`:''}]`
}
export type Role = 'user' | 'assistant' | 'call' | 'result' | 'delegate'
export interface Evidence {
  id: string
  source: string
  seq: number
  time: number
  role: Role
  text: string
  digest: string
  incomplete: boolean
}
export interface Source {
  id: string
  time: number
  title: string
  count: number
  bytes: number
  child: boolean
}
export type Hit = Omit<Evidence, 'text' | 'digest'> & {
  title: string
  excerpt: string
  offset: number
  line?: number
  matched: string[]
}
export type View = {
  workspace: string
  enabled: boolean
  sources: Source[]
  hidden: Source[]
  pinned: Hit[]
  count: number
  fault: boolean
}
export type Preview = {ticket: string; sources: Source[]; skipped: number}
export type Passage = {focus: string; title: string; rows: Evidence[]; earlier?: string; later?: string}
export type Reply = {
  status: View
  preview: Preview
  import: View
  capture: View
  search: Hit[]
  read: Passage
  hide: View
  restore: View
  pin: View
  purge: View
}
export type Method = keyof Reply
export type Payload = {
  sessionId: string
  ticket?: string
  selected?: string[]
  enabled?: boolean
  query?: string
  source?: string
  anchor?: string
  confirm?: string
}
