import { createContext, useContext, useState, type KeyboardEvent } from 'react'
import type { AgentMessage } from 'kehikot-module-protocol'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { ID } from '../manifest.ts'
import {
  STATE_WORDS,
  ago,
  keyOf,
  openQuestion,
  placeWords,
  shortId,
  targetWords,
  type Target,
  type Thread,
} from './model.ts'

/**
 * What the page draws, given everything already decided (`model.ts`). Every state is said in words
 * as well as by colour; every control is a real button or field with a name.
 */

/** Answer a question: one of its choices, pressed. */
export type Choose = (question: AgentMessage, thread: Thread, choice: string) => void

export function StateBadge({ thread }: { thread: Thread }) {
  const variant = thread.state === 'asks' ? 'default' : thread.state === 'working' ? 'secondary' : 'outline'
  return (
    <Badge variant={variant} data-state={thread.state}>
      {STATE_WORDS[thread.state]}
    </Badge>
  )
}

/**
 * Why the person's last answer to a question was not sent, by the question's id (#834): said on the
 * question itself, where they pressed, and not only under the composer, which a small container does
 * not show. `setting` when it is the setting that is off: then the question offers to open it.
 */
export interface Refusal {
  why: string
  setting: boolean
}
/** What the person can do about a question besides answering it, and what became of their answer. */
export interface Refusals {
  of(question: number): Refusal | null
  openSetting(): void
  /** Take a question off the list without answering it (#840). The session is not told. */
  dismiss(question: AgentMessage): void
  /** Take a session off the lists until something new is said in it. The session is not told. */
  dismissThread(thread: Thread): void
}
export const RefusalsContext = createContext<Refusals>({ of: () => null, openSetting: () => {}, dismiss: () => {}, dismissThread: () => {} })

/** Dismiss: the person's way to clear a question that no longer applies or was answered elsewhere (#840). */
function Dismiss({ question }: { question: AgentMessage }) {
  const { dismiss } = useContext(RefusalsContext)
  return (
    <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => dismiss(question)} title="Take it off the list without answering. The session is not told." data-dismiss={question.id}>
      Dismiss
    </Button>
  )
}

/** Dismiss, for a session with no question waiting: the person's way to clear what it last reported. */
function DismissThread({ thread, className }: { thread: Thread; className?: string }) {
  const { dismissThread } = useContext(RefusalsContext)
  if (thread.state === 'asks') return null
  return (
    <Button
      size="xs"
      variant="ghost"
      className={cn('text-muted-foreground shrink-0', className)}
      onClick={() => dismissThread(thread)}
      aria-label={`Dismiss ${thread.name}${thread.ref ? ` ${shortId(thread.ref.session)}` : ''}`}
      title="Take it off the list until something new is said. The session is not told."
      data-dismiss-thread={thread.key}
    >
      Dismiss
    </Button>
  )
}

/** What became of the person's last answer to this question, when it was not sent. */
export function NotSent({ question }: { question: AgentMessage }) {
  const refusals = useContext(RefusalsContext)
  const refused = refusals.of(question.id)
  if (!refused) return null
  return (
    <div className="mt-1.5 flex flex-col items-start gap-1 text-xs" data-not-sent={question.id}>
      <p role="alert" className="text-destructive break-words">
        Your answer was not sent. {refused.why}
      </p>
      {refused.setting ? (
        <Button size="xs" variant="outline" onClick={() => refusals.openSetting()}>
          Open the setting
        </Button>
      ) : null}
    </div>
  )
}

/** A question's choices, as buttons; nothing for one already answered. Why the last answer was not sent, under them. */
export function Choices({ question, thread, choose, busy }: { question: AgentMessage; thread: Thread; choose: Choose; busy: boolean }) {
  return (
    <>
      <div className="mt-1.5 flex flex-wrap gap-1.5" role="group" aria-label={`Answers to ${thread.name}’s question`}>
        {question.choices.map((choice) => (
          <Button key={choice} size="xs" variant="outline" disabled={busy} onClick={() => choose(question, thread, choice)} data-choice={choice}>
            {choice}
          </Button>
        ))}
        <Dismiss question={question} />
      </div>
      <NotSent question={question} />
    </>
  )
}

/** The oldest waiting question, with its choices: what a container folded small shows. */
export function QuestionCard({ thread, question, choose, busy, now, onOpen }: { thread: Thread; question: AgentMessage; choose: Choose; busy: boolean; now: number; onOpen?: () => void }) {
  return (
    <article className="border-border bg-card rounded-md border p-2 text-sm" data-question={question.id} aria-label={`Question from ${thread.name}`}>
      <header className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
        <span className="text-foreground truncate font-medium">{thread.name}</span>
        <span className="truncate">{shortId(thread.ref?.session ?? '')}</span>
        <span className="ml-auto shrink-0">{ago(Date.parse(question.at), now)}</span>
      </header>
      <p className="mt-1 break-words whitespace-pre-wrap">{question.body}</p>
      <Choices question={question} thread={thread} choose={choose} busy={busy} />
      {onOpen ? (
        <Button size="xs" variant="link" className="mt-1 h-auto px-0" onClick={onOpen}>
          Answer in words
        </Button>
      ) : null}
    </article>
  )
}

/** `away`: how many sessions are off the list. */
export function ThreadList({ threads, away = 0, open, onOpen, now }: { threads: Thread[]; away?: number; open: string | null; onOpen: (key: string) => void; now: number }) {
  if (!threads.length && away) {
    return <p className="text-muted-foreground p-3 text-sm">Nothing new from your agent sessions. One you dismissed, or that said nothing for a day, is back here when it writes again.</p>
  }
  if (!threads.length) {
    return <p className="text-muted-foreground p-3 text-sm">No agent session has written here yet. Sessions on this kehikko are told to send their questions and reports here.</p>
  }
  return (
    <ul className="divide-border divide-y" aria-label="Agent sessions">
      {threads.map((thread) => {
        const last = thread.messages.at(-1)
        return (
          <li key={thread.key} className={cn('flex min-w-0 items-end', open === thread.key && 'bg-accent')}>
            <button
              type="button"
              onClick={() => onOpen(thread.key)}
              aria-current={open === thread.key ? 'true' : undefined}
              className={cn('hover:bg-accent focus-visible:ring-ring/50 flex min-w-0 flex-1 flex-col gap-0.5 px-3 py-2 text-left outline-none focus-visible:ring-[3px]', open === thread.key && 'bg-accent')}
              data-thread={thread.key}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-sm font-medium">{thread.name}</span>
                {thread.ref ? <span className="text-muted-foreground truncate text-xs">{shortId(thread.ref.session)}</span> : null}
                <span className="ml-auto shrink-0">
                  <StateBadge thread={thread} />
                </span>
              </span>
              <span className="text-muted-foreground truncate text-xs">
                {thread.ref ? placeWords(thread.place) : 'Messages to a place or everyone'}
                {last ? ` · ${ago(Date.parse(last.at), now)}` : ''}
              </span>
              {thread.report ? <span className="truncate text-xs">Working on: {thread.report.body}</span> : null}
            </button>
            <DismissThread thread={thread} className="mr-1.5 mb-1" />
          </li>
        )
      })}
    </ul>
  )
}

function kindWords(message: AgentMessage): string | null {
  if (message.kind === 'question') return 'Question'
  if (message.kind === 'report') return 'Report'
  return null
}

export function ThreadView({ thread, choose, busy, now }: { thread: Thread; choose: Choose; busy: boolean; now: number }) {
  const answered = new Map(thread.questions.map((one) => [one.message.id, one.answer]))
  const dismissed = new Set(thread.questions.filter((one) => one.dismissed).map((one) => one.message.id))
  return (
    <section aria-label={`Conversation with ${thread.name}`} className="flex min-w-0 flex-col gap-2 p-3">
      <header className="flex min-w-0 flex-wrap items-center gap-1.5">
        <h2 className="truncate text-sm font-semibold">{thread.name}</h2>
        {thread.ref ? <span className="text-muted-foreground text-xs">session {shortId(thread.ref.session)}</span> : null}
        {thread.ref ? <span className="text-muted-foreground text-xs">· {placeWords(thread.place)}</span> : null}
        <span className="ml-auto">
          <StateBadge thread={thread} />
        </span>
      </header>
      <ol className="flex flex-col gap-2" aria-label="Messages">
        {thread.messages.map((message) => {
          const mine = message.from.module === ID
          const answer = answered.get(message.id)
          return (
            <li key={message.id} className={cn('flex min-w-0 flex-col', mine ? 'items-end' : 'items-start')} data-message={message.id}>
              <div className={cn('max-w-[90%] rounded-md px-2.5 py-1.5 text-sm', mine ? 'bg-primary text-primary-foreground' : 'bg-muted')}>
                <div className={cn('flex gap-1.5 text-[11px]', mine ? 'text-primary-foreground/80' : 'text-muted-foreground')}>
                  <span>{mine ? (message.from.person ? 'You' : 'Orchestrator') : thread.name}</span>
                  {kindWords(message) ? <span>· {kindWords(message)}</span> : null}
                  {message.replyTo !== null ? <span>· answering #{message.replyTo}</span> : null}
                  <span>· {ago(Date.parse(message.at), now)}</span>
                </div>
                <p className="break-words whitespace-pre-wrap">{message.body}</p>
                {message.kind === 'question' && !mine ? (
                  answer ? (
                    <p className="text-muted-foreground mt-1 text-xs">Answered: {answer.body}</p>
                  ) : dismissed.has(message.id) ? (
                    <p className="text-muted-foreground mt-1 text-xs">Dismissed</p>
                  ) : (
                    <Choices question={message} thread={thread} choose={choose} busy={busy} />
                  )
                ) : null}
              </div>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

export function Board({ threads, now }: { threads: Thread[]; now: number }) {
  const reporting = threads.filter((one) => one.report && !one.away)
  return (
    <section aria-label="Working on" className="p-3">
      <h2 className="text-muted-foreground mb-1.5 text-xs font-medium tracking-wide uppercase">Working on</h2>
      {reporting.length ? (
        <ul className="flex flex-col gap-1.5">
          {reporting.map((thread) => (
            <li key={thread.key} className="flex min-w-0 flex-col text-sm" data-board={thread.key}>
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-medium">{thread.name}</span>
                <span className="text-muted-foreground truncate text-xs">{placeWords(thread.place)}</span>
                <span className="ml-auto shrink-0">
                  <StateBadge thread={thread} />
                </span>
              </span>
              <span className="break-words">{thread.report!.body}</span>
              <span className="text-muted-foreground flex items-center text-xs">
                {ago(Date.parse(thread.report!.at), now)}
                <DismissThread thread={thread} className="ml-auto" />
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground text-sm">No session says it is working on anything now.</p>
      )}
    </section>
  )
}

export interface ComposerProps {
  targets: Target[]
  target: number
  onTarget: (index: number) => void
  threads: Thread[]
  /** The question typed words would answer, in the open thread. */
  answering: AgentMessage | null
  busy: boolean
  send: (body: string) => void
  said: string | null
}

export function Composer({ targets, target, onTarget, threads, answering, busy, send, said }: ComposerProps) {
  const [text, setText] = useState('')
  const go = () => {
    const body = text.trim()
    if (!body || busy) return
    send(body)
    setText('')
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      go()
    }
  }
  return (
    <form
      className="border-border flex flex-col gap-1.5 border-t p-2"
      aria-label="Write to agent sessions"
      onSubmit={(event) => {
        event.preventDefault()
        go()
      }}
    >
      <div className="flex min-w-0 items-center gap-1.5 text-xs">
        <label htmlFor="orchestrator-to" className="text-muted-foreground shrink-0">
          To
        </label>
        <select
          id="orchestrator-to"
          className="border-input bg-background focus-visible:ring-ring/50 h-7 min-w-0 flex-1 rounded-md border px-1.5 text-xs outline-none focus-visible:ring-[3px]"
          value={target}
          onChange={(event) => onTarget(Number(event.target.value))}
        >
          {targets.map((one, index) => (
            <option key={index} value={index}>
              {targetWords(one, threads)}
            </option>
          ))}
        </select>
      </div>
      {answering ? <p className="text-muted-foreground text-xs">Answers: {answering.body.length > 80 ? `${answering.body.slice(0, 79)}…` : answering.body}</p> : null}
      <div className="flex items-end gap-1.5">
        <textarea
          aria-label="Message"
          rows={2}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKey}
          maxLength={2000}
          placeholder="Write to the session — Enter sends, Shift+Enter is a new line"
          className="border-input bg-background focus-visible:ring-ring/50 min-h-9 min-w-0 flex-1 resize-y rounded-md border px-2 py-1.5 text-sm outline-none focus-visible:ring-[3px]"
        />
        <Button type="submit" size="sm" disabled={busy || !text.trim()}>
          Send
        </Button>
      </div>
      {said ? (
        <p className="text-xs" role="status">
          {said}
        </p>
      ) : null}
    </form>
  )
}

export { keyOf, openQuestion }
