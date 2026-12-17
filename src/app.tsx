import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { CONTENT_MESSAGES, PERSON_MESSAGES_SETTING, messageMineResult, messageSendResult, newsStamp, type AgentMessage } from 'kehikot-module-protocol'
import { ask } from 'kehikot-module-protocol/client'
import { useHost, useKept, useNews, type KeepsFor } from 'kehikot-module-protocol/client/react'

import { ID } from '../manifest.ts'
import {
  INTRO,
  NOT_ALLOWED,
  activityItems,
  dismissalOf,
  footerItems,
  headerItems,
  keyOf,
  knowsUs,
  levelOf,
  openQuestion,
  shouldAnnounce,
  shown,
  threadsOf,
  toOf,
  waiting,
  working,
  type Target,
  type View,
} from './model.ts'
import { useBox } from './use-box.ts'
import { Board, Composer, QuestionCard, RefusalsContext, ThreadList, ThreadView, type Choose, type Refusal, type Refusals } from './view.tsx'

/**
 * The page: the person's one place to talk with their agent sessions.
 *
 * Everything goes through the host (protocol 2.50.0): `messages.mine` to read what sessions sent
 * here and what was sent from here, `messages.post` for this module's introduction, `messages.say`
 * for the person's own words — which the host marks as theirs only for a press in this page — and
 * `activity.set` for a needs-you item per question waiting. The header picks what is shown; the
 * footer says how many questions wait and how many agents work.
 */

/**
 * How often the page reads again on its own while it is on screen, beside the host's news: a safety net for a push
 * that was lost (a dropped stream, a host that missed announcing a message). News is the way the page learns; this
 * only catches what news lost, at a cost of one `messages.mine` every three minutes while visible.
 */
export const SAFETY_EVERY_MS = 3 * 60_000

/** What the page needs from the host: the protocol's `useHost`, narrowed, so a test can stand in. */
export interface Bridge {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>
  header(items: unknown[]): void
  footer(items: unknown[]): void
  activity(items: unknown[]): void
  /** Say the page is drawn (protocol 2.70.0): the host's cover, held until then, comes off. Optional so a test can stand in. */
  ready?(): void
  projectId: string | null
  epic: string | null
  kehikko: string | null
  visible: boolean
}

/** Where this module remembers whom it introduced itself to (its own server, `/api/introduced`). */
export interface IntroStore {
  read(project: string): Promise<{ sessions: Record<string, number>; places: Record<string, number>; dismissed?: Record<string, number> }>
  note(project: string, add: { sessions?: string[]; places?: string[]; dismissed?: string[] }): Promise<void>
}

export const serverIntroStore: IntroStore = {
  async read(project) {
    const asked = await ask<{ sessions?: Record<string, number>; places?: Record<string, number>; dismissed?: Record<string, number> }>('/api/introduced', { query: { project } })
    return asked.ok ? { sessions: asked.body.sessions ?? {}, places: asked.body.places ?? {}, dismissed: asked.body.dismissed ?? {} } : { sessions: {}, places: {} }
  },
  async note(project, add) {
    await ask('/api/introduced', { body: { project, ...add } })
  },
}

const refusedWords = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * `news`: the print of the host's news of messages (`newsStamp` over `CONTENT_MESSAGES`, protocol 2.146.0). It moves when
 * a message was sent or cleared, and the page reads again then, never on a clock. Beside the bridge, not in it, so news
 * leaves the bridge, and everything keyed on it, as it was.
 */
export function Orchestrator({ bridge, news = '', store = serverIntroStore, view, now: clock = Date.now, safetyMs = SAFETY_EVERY_MS }: { bridge: Bridge; news?: string; store?: IntroStore; view: View; now?: () => number; safetyMs?: number }) {
  const [messages, setMessages] = useState<AgentMessage[]>([])
  const [open, setOpen] = useState<string | null>(null)
  const [targetIndex, setTargetIndex] = useState(0)
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  const [trouble, setTrouble] = useState<string | null>(null)
  /* Why the person's last answer to a question was not sent, by the question's id: said on the question (#834). */
  const [refused, setRefused] = useState<ReadonlyMap<number, Refusal>>(new Map())
  /* The messages the person dismissed (#840, #1029): questions, reports and the last said in a session; kept in this module's machine folder. */
  const [dismissed, setDismissed] = useState<ReadonlySet<number>>(new Set())
  /* When each session's work ended, as the host says with every read (protocol 2.193.0); an older host says none. */
  const [ended, setEnded] = useState<ReadonlyMap<string, number>>(new Map())
  const [now, setNow] = useState(() => clock())
  /* Whether the first read of the messages has come back, or failed. */
  const [loaded, setLoaded] = useState(false)
  const introduced = useRef<Set<string>>(new Set())
  const last = useRef(0)
  const project = bridge.projectId
  const rootRef = useRef<HTMLDivElement | null>(null)
  const box = useBox(rootRef)
  const level = levelOf(box)

  /* ---- reading ---- */

  /* The latest bridge, read by `read`: a new bridge (the page shown or hidden) is no reason to read everything again. */
  const bridgeRef = useRef(bridge)
  bridgeRef.current = bridge
  const read = useCallback(async () => {
    const bridge = bridgeRef.current
    try {
      const fresh: AgentMessage[] = []
      let since: number | undefined = last.current || undefined
      for (let round = 0; round < 20; round++) {
        const got = messageMineResult.parse(await bridge.request('messages.mine', since === undefined ? {} : { since }))
        fresh.push(...got.messages)
        setEnded(new Map(got.ended.map((one) => [keyOf(one), Date.parse(one.at)])))
        const newest = got.messages.at(-1)?.id
        if (newest !== undefined) since = newest
        if (!got.more || newest === undefined) break
      }
      if (fresh.length) {
        last.current = Math.max(last.current, ...fresh.map((one) => one.id))
        setMessages((was) => {
          const byId = new Map(was.map((one) => [one.id, one]))
          for (const one of fresh) byId.set(one.id, one)
          return [...byId.values()].sort((a, b) => a.id - b.id)
        })
      }
      setTrouble(null)
    } catch (error) {
      setTrouble(`Could not read messages: ${refusedWords(error)}`)
    }
    setNow(clock())
    setLoaded(true)
  }, [clock])

  useEffect(() => {
    last.current = 0
    setMessages([])
    void read()
  }, [project, read])

  /* Read again when the host says the messages moved: once per burst, and while hidden once when shown again (`useNews`). */
  useNews(news, bridge.visible, () => void read())

  /* And on its own every `safetyMs` while on screen, so a lost push is caught within minutes (`SAFETY_EVERY_MS`). */
  useEffect(() => {
    if (!bridge.visible) return
    const timer = setInterval(() => void read(), safetyMs) // kehikot-polling: allow safety net for a missed messages push
    return () => clearInterval(timer)
  }, [bridge.visible, read, safetyMs])

  /* ---- the introduction: announced at this kehikko; the host hands each session at most one, ever ---- */

  useEffect(() => {
    if (!project) return
    let gone = false
    void (async () => {
      const known = await store.read(project).catch(() => ({ sessions: {}, places: {} }))
      if (gone) return
      for (const key of Object.keys(known.sessions)) introduced.current.add(key)
      const kept = Object.keys(('dismissed' in known && known.dismissed) || {}).map(Number).filter(Number.isFinite)
      if (kept.length) setDismissed((was) => new Set([...was, ...kept]))
      if (!shouldAnnounce(known.places, bridge.kehikko, clock())) return
      try {
        const sent = messageSendResult.parse(await bridge.request('messages.post', { to: { place: { kehikko: bridge.kehikko } }, once: true, body: INTRO }))
        if (sent.outcome === 'sent') await store.note(project, { places: [bridge.kehikko!] })
      } catch {
        /* A host before 2.50.0, or none: the agentSays line still tells every session. */
      }
    })()
    return () => {
      gone = true
    }
  }, [project, bridge, store, clock])

  /* Sessions that wrote here already know this module: no introduction for them. */
  useEffect(() => {
    if (!project) return
    const fresh = knowsUs(messages).filter((key) => !introduced.current.has(key))
    if (!fresh.length) return
    for (const key of fresh) introduced.current.add(key)
    void store.note(project, { sessions: fresh }).catch(() => {})
  }, [messages, project, store])

  /* ---- what is decided ---- */

  const threads = useMemo(() => threadsOf(messages, now, dismissed, ended), [messages, now, dismissed, ended])
  const visibleThreads = useMemo(() => shown(threads, view), [threads, view])
  const openThread = threads.find((one) => one.key === open) ?? null

  const targets = useMemo<Target[]>(() => {
    const out: Target[] = []
    if (openThread?.ref) out.push({ kind: 'session', ref: openThread.ref })
    for (const thread of threads) if (thread.ref && thread !== openThread) out.push({ kind: 'session', ref: thread.ref })
    if (bridge.kehikko) out.push({ kind: 'kehikko', key: bridge.kehikko })
    if (bridge.epic) out.push({ kind: 'epic', epic: bridge.epic })
    out.push({ kind: 'everyone' })
    return out
  }, [threads, openThread, bridge.kehikko, bridge.epic])

  useEffect(() => setTargetIndex(0), [open])

  /* The host's cover is held until the page is drawn (protocol 2.70.0): once the first read has come back. */
  useEffect(() => {
    if (loaded) bridge.ready?.()
  }, [loaded, bridge])

  useEffect(() => bridge.header(headerItems(view)), [bridge, view])
  useEffect(() => bridge.footer(footerItems(threads, trouble)), [bridge, threads, trouble])
  useEffect(() => bridge.activity(activityItems(threads)), [bridge, threads])

  /* ---- sending, as the person ---- */

  const note = useCallback((question: number, refusal: Refusal | null) => {
    setRefused((was) => {
      const next = new Map(was)
      if (refusal) next.set(question, refusal)
      else next.delete(question)
      return next
    })
  }, [])

  /* The setting, opened in Kehikot at its line on the person's press (protocol 2.90.0, `settings.open`). */
  const refusals = useMemo<Refusals>(
    () => ({
      of: (question) => refused.get(question) ?? null,
      openSetting: () => {
        void bridge.request('settings.open', { key: PERSON_MESSAGES_SETTING.key }).catch(() => setSaid(NOT_ALLOWED))
      },
      dismiss: (question) => {
        setDismissed((was) => new Set([...was, question.id]))
        if (project) void store.note(project, { dismissed: [String(question.id)] }).catch(() => {})
      },
      dismissThread: (thread) => {
        const ids = dismissalOf(thread)
        setDismissed((was) => new Set([...was, ...ids]))
        if (project) void store.note(project, { dismissed: ids.map(String) }).catch(() => {})
      },
    }),
    [refused, bridge, project, store],
  )

  const sayAsPerson = useCallback(
    async (target: Target, body: string, answering: AgentMessage | null) => {
      setBusy(true)
      setSaid(null)
      try {
        /* The first word to a session: the introduction, before the person's message (once, ever). */
        if (target.kind === 'session' && project && !introduced.current.has(keyOf(target.ref))) {
          const key = keyOf(target.ref)
          const intro = messageSendResult.safeParse(await bridge.request('messages.post', { to: toOf(target), once: true, body: INTRO }).catch(() => null))
          if (intro.success && intro.data.outcome === 'sent') {
            introduced.current.add(key)
            void store.note(project, { sessions: [key] }).catch(() => {})
          }
        }
        const params: Record<string, unknown> = { to: toOf(target), body }
        if (answering) {
          params.replyTo = answering.id
          if (answering.thread) params.thread = answering.thread
        }
        const sent = messageSendResult.parse(await bridge.request('messages.say', params))
        if (sent.outcome === 'sent') {
          setSaid('Sent.')
          if (answering) note(answering.id, null)
        } else {
          const setting = /allowed/.test(sent.why)
          setSaid(setting ? NOT_ALLOWED : `Not sent: ${sent.why}`)
          if (answering) note(answering.id, { why: setting ? NOT_ALLOWED : sent.why, setting })
        }
      } catch (error) {
        setSaid(`Not sent: ${refusedWords(error)}`)
        if (answering) note(answering.id, { why: refusedWords(error), setting: false })
      } finally {
        setBusy(false)
        void read()
      }
    },
    [bridge, project, store, read, note],
  )

  const choose: Choose = useCallback(
    (question, thread, choice) => {
      if (!thread.ref) return
      void sayAsPerson({ kind: 'session', ref: thread.ref }, choice, question)
    },
    [sayAsPerson],
  )

  const index = Math.min(targetIndex, targets.length - 1)
  const target = targets[index]!
  const answering = target.kind === 'session' && openThread?.ref && keyOf(target.ref) === openThread.key ? openQuestion(openThread) : null
  const composer = (
    <Composer
      targets={targets}
      target={index}
      onTarget={setTargetIndex}
      threads={threads}
      answering={answering}
      busy={busy}
      send={(body) => void sayAsPerson(target, body, answering)}
      said={said}
    />
  )
  const asks = waiting(threads)

  /* ---- drawing, by how much fits ---- */

  if (level === 'glance') {
    return (
      <RefusalsContext.Provider value={refusals}>
      <div data-kehikot-page ref={rootRef} data-kehikot-scroll className="text-foreground h-full overflow-auto p-2" data-level="glance">
        {asks.length ? (
          <section aria-label="Questions waiting" className="flex flex-col gap-2">
            {asks.length > 1 ? <p className="text-muted-foreground text-xs">{asks.length} questions waiting</p> : null}
            {asks.map(({ thread, question }) => (
              <QuestionCard key={question.id} thread={thread} question={question} choose={choose} busy={busy} now={now} />
            ))}
          </section>
        ) : (
          <p className="text-muted-foreground text-sm">No questions waiting. {working(threads).length} working.</p>
        )}
      </div>
      </RefusalsContext.Provider>
    )
  }

  const list = (
    <>
      {asks.length && !openThread ? (
        <section aria-label="Questions waiting" className="flex flex-col gap-2 p-2">
          {asks.map(({ thread, question }) => (
            <QuestionCard key={question.id} thread={thread} question={question} choose={choose} busy={busy} now={now} onOpen={() => setOpen(thread.key)} />
          ))}
        </section>
      ) : null}
      <ThreadList threads={visibleThreads} away={threads.filter((one) => one.away).length} open={open} onOpen={setOpen} now={now} />
    </>
  )

  if (level === 'list') {
    return (
      <RefusalsContext.Provider value={refusals}>
      <div data-kehikot-page ref={rootRef} className="text-foreground flex h-full min-w-0 flex-col" data-level="list">
        <div data-kehikot-scroll className="min-h-0 flex-1 overflow-auto">
          {openThread ? (
            <>
              <button type="button" className="text-muted-foreground hover:text-foreground px-3 pt-2 text-xs" onClick={() => setOpen(null)}>
                ← All sessions
              </button>
              <ThreadView thread={openThread} choose={choose} busy={busy} now={now} />
            </>
          ) : view === 'working' ? (
            <Board threads={threads} now={now} />
          ) : (
            list
          )}
        </div>
        {composer}
      </div>
      </RefusalsContext.Provider>
    )
  }

  return (
    <RefusalsContext.Provider value={refusals}>
    <div data-kehikot-page ref={rootRef} className="text-foreground grid h-full min-w-0 grid-cols-[minmax(200px,2fr)_3fr]" data-level="full">
      <aside className="border-border flex min-h-0 min-w-0 flex-col overflow-auto border-r">
        {list}
        <Board threads={threads} now={now} />
      </aside>
      <main className="flex min-h-0 min-w-0 flex-col">
        <div data-kehikot-scroll className="min-h-0 flex-1 overflow-auto">
          {openThread ? (
            <ThreadView thread={openThread} choose={choose} busy={busy} now={now} />
          ) : (
            <p className="text-muted-foreground p-3 text-sm">Pick a session to read its conversation, or write to a place or everyone below.</p>
          )}
        </div>
        {composer}
      </main>
    </div>
    </RefusalsContext.Provider>
  )
}

const isView = (value: unknown): value is View => value === 'all' || value === 'questions' || value === 'working'

/**
 * The header's "show" switch, kept by the host for this container (protocol 2.51.0, `useKept` under
 * the key `view`): the host keeps it per space (2.133.0), so a kehikko swap keeps the choice, and it is back after the
 * app restarts. The open conversation is not kept: it decides whom the composer writes to, and a
 * restart should not quietly address the next message to a session.
 */
export function useView(host: KeepsFor): [View, (press: { item: string; value?: unknown }) => true | string] {
  const [view, setView] = useKept<View>(host, 'view', 'all', isView)
  const press = (press: { item: string; value?: unknown }): true | string => {
    if (press.item !== 'view') return 'This container has no such item.'
    if (isView(press.value)) {
      setView(press.value)
      return true
    }
    return 'Show all sessions, the questions, or what they work on.'
  }
  return [view, press]
}

export function App() {
  const pressed = useRef<(press: { item: string; value?: unknown }) => true | string>(() => 'Not ready yet.')
  const host = useHost(ID, {
    onPress: (press) => pressed.current(press),
    onGoto: (_message, answerBack) => answerBack(false, 'This container holds conversations with agent sessions, not references.'),
  })
  const [view, press] = useView(host)
  pressed.current = press
  const { request, header, footer, activity, ready, projectId, epic, kehikko, visible } = host
  const news = newsStamp(host.context, { topics: [CONTENT_MESSAGES] })
  const bridge = useMemo<Bridge>(
    () => ({
      request: (method, params = {}) => request(method, params),
      header: (items) => header(items as never),
      footer: (items) => footer(items as never),
      activity: (items) => activity(items as never),
      ready,
      projectId,
      epic,
      kehikko: kehikko?.key ?? null,
      visible,
    }),
    [request, header, footer, activity, ready, projectId, epic, kehikko?.key, visible],
  )
  return <Orchestrator bridge={bridge} news={news} view={view} />
}
