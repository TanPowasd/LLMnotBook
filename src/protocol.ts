export const channel = '/llmnotbook'
export const plugin = 'dsh-llmnotbook'
export const recallName = 'notebook_recall'
export const citationPattern = /^\[([a-f0-9]{24})#(\d{1,16}) · ([a-f0-9]{24})(?::L([1-9]\d{0,9}))?\]/
export function citation(row: Pick<Evidence,'source'|'seq'|'id'>, line?: number) {
  return `[${row.source}#${row.seq} · ${row.id}${line?`:L${line}`:''}]`
}
export type Role = 'user' | 'assistant' | 'call' | 'result' | 'delegate' | 'document' | 'note'
export type Route = {provider:string; model:string}
export type RecallGrant = {route:Route; sources:{id:string;count:number;end:number;version:string}[];links?:string[];reminders?:boolean}
export type DueItem = {id:string;dueAt:number;timeKnown:boolean;closed?:boolean}
export type Reference = {source:string; anchor:string; seq:number; line:number; quote:string}
export type Point=Omit<Reference,'quote'>
export const linkLabels={replaces:'替代',conflicts:'与之冲突',supports:'提供依据'} as const
export type LinkKind=keyof typeof linkLabels
export type DecisionLink={id:string;kind:LinkKind;from:Point;to:Point;recordedAt:number;effectiveOn?:string}
export const slotLabels={goal:'用户目标',constraint:'用户约束',verified:'工具报告通过',blocker:'阻塞线索',next:'待确认的下一步',reported:'助手转述',candidate:'候选任务',recent:'最近记录'} as const
export type TaskSlot=keyof typeof slotLabels
export type Trace={links:DecisionLink[];notice:string;resume?:boolean;ambiguous?:boolean;appointments?:boolean}
export const claimLabels={fact:'结论',plan:'计划',trial:'试验',reported:'转述',conflict:'冲突',inference:'推测',excerpt:'摘录'} as const
export type Claim = {kind:keyof typeof claimLabels; text:string; refs:Reference[];slot?:TaskSlot;due?:DueItem}
export type Answer = {
  trace?:Trace
  question:string; selected:string[]; claims:Claim[]; ticket?:string
  previousQuestion?:string
  mode:'local'|'model'|'insufficient'; reason?:string
}
export type Note = {id:string; title:string; time:number; claims:Claim[]; promoted:boolean; previousQuestion?:string; partial?:boolean}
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
  kind?: 'document'|'note'
  dependents?:number
  version?:string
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
  notes: Note[]
  recall: RecallGrant|null
  links:DecisionLink[]
  linkFault:boolean
  count: number
  fault: boolean
}
export type Preview = {ticket: string; sources: Source[]; skipped: number}
export type Passage = {focus: string; title: string; rows: Evidence[]; earlier?: string; later?: string}
export type Reply = {
  model: {route:Route|null; authorized:boolean;grant:Route|null}
  authorize: {route:Route|null; authorized:boolean;grant:Route|null}
  share: View
  relate:View
  unrelate:View
  ask: Answer
  saveNote: View
  promote: View
  addText: {view:View;id:string}
  status: View
  preview: Preview
  import: View
  capture: View
  settle: View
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
  followUp?:string
  relation?:{kind:LinkKind;from:number;to:number;fromLine?:number;toLine?:number;effectiveOn?:string}
  linkId?:string
  links?:string[]
  ticket?: string
  selected?: string[]
  versions?: string[]
  enabled?: boolean
  reminders?:boolean
  dueId?:string
  query?: string
  source?: string
  anchor?: string
  confirm?: string
  title?:string
  text?:string
  route?:Route
}
