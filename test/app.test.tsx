import { afterEach, describe, expect, test } from 'bun:test'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { agentMessageSchema, type AgentMessage } from 'kehikot-module-protocol'

import { ID } from '../manifest.ts'
import { Orchestrator, type Bridge, type IntroStore } from '../src/app.tsx'
import { INTRO, NOT_ALLOWED } from '../src/model.ts'

/**
 * The page against a stand-in host: the threads drawn from `messages.mine`, a choice pressed and
 * sent as the person's answer, the introduction before the first word to a session (once), the
 * announcement at the kehikko, and the needs-you item raised and withdrawn.
 */

const NOW = Date.parse('2026-11-04T12:00:00Z')

afterEach(cleanup)

let ids = 0
const message = (over: Record<string, unknown> = {}): AgentMessage =>
  agentMessageSchema.parse({
    id: ++ids,
    at: new Date(NOW - 60_000).toISOString(),
    from: { module: 'kehikot.claude', name: 'Claude', session: 'sess-1', place: { epic: 'methods', parts: [], kehikko: 'writing' } },
    to: { module: ID },
    thread: null,
    body: 'hello',
    ...over,
  })

interface Asked {
  method: string
  params: Record<string, unknown>
}

function standIn(start: AgentMessage[], introduced: string[] = [], say?: (params: Record<string, unknown>) => unknown) {
  const kept = [...start]
  const asked: Asked[] = []
  const activity: unknown[][] = []
  const footers: unknown[][] = []
  const notes: Array<{ sessions?: string[]; places?: string[]; dismissed?: string[] }> = []
  const dismissed: string[] = []
  const ended: Array<{ module: string; session: string; at: string }> = []
  const bridge: Bridge = {
    async request(method, params = {}) {
      asked.push({ method, params })
      if (method === 'messages.mine') {
        const since = typeof params.since === 'number' ? params.since : 0
        return { messages: kept.filter((one) => one.id > since), more: 0, ended: [...ended] }
      }
      if (method === 'messages.post') {
        const one = message({ from: { module: ID, name: 'Agent Questions', session: null, place: { epic: null, parts: [], kehikko: null } }, to: params.to, body: params.body, once: true })
        kept.push(one)
        return { outcome: 'sent', id: one.id, why: '' }
      }
      if (method === 'messages.say') {
        if (say) return say(params)
        const one = message({ from: { module: ID, name: 'Agent Questions', session: null, place: { epic: null, parts: [], kehikko: null }, person: true }, ...params })
        kept.push(one)
        return { outcome: 'sent', id: one.id, why: '' }
      }
      throw new Error(`unexpected ${method}`)
    },
    header: () => {},
    footer: (items) => void footers.push(items),
    activity: (items) => void activity.push(items),
    projectId: 'proj-1',
    epic: 'methods',
    kehikko: 'writing',
    visible: false,
  }
  const store: IntroStore = {
    read: async () => ({ sessions: Object.fromEntries(introduced.map((key) => [key, 1])), places: {}, dismissed: Object.fromEntries(dismissed.map((id) => [id, 1])) }),
    note: async (_project, add) => {
      notes.push(add)
      dismissed.push(...(add.dismissed ?? []))
    },
  }
  return { bridge, store, asked, activity, footers, notes, kept, ended }
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)))
}

describe('the Orchestrator page', () => {
  test('a question from a session is drawn first, with its choices, and raises a needs-you item', async () => {
    const q = message({ kind: 'question', choices: ['Postgres', 'SQLite'], body: 'Which database?' })
    const report = message({ from: { module: 'kehikot.codex', name: 'Codex', session: 'c-1', place: { epic: 'results', parts: [], kehikko: 'writing' } }, kind: 'report', body: 'Working on the parser' })
    const host = standIn([q, report])
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    const waiting = screen.getByRole('region', { name: 'Questions waiting' })
    expect(within(waiting).getByText('Which database?')).toBeTruthy()
    expect(within(waiting).getByRole('button', { name: 'Postgres' })).toBeTruthy()
    expect(screen.getByRole('list', { name: 'Agent sessions' }).textContent).toContain('Waiting for you')
    expect(screen.getByRole('region', { name: 'Working on' }).textContent).toContain('Working on the parser')
    const items = host.activity.at(-1) as Array<{ state: string; id: string }>
    expect(items).toEqual([expect.objectContaining({ state: 'attention', id: `question-${q.id}` })])
    expect(JSON.stringify(host.footers.at(-1))).toContain('1 question waiting')
    expect(JSON.stringify(host.footers.at(-1))).toContain('1 agent working')
  })

  test('pressing a choice sends the person’s answer to that session, replying to the question, and withdraws the item', async () => {
    const q = message({ kind: 'question', choices: ['Postgres', 'SQLite'], body: 'Which database?', thread: 'db' })
    const host = standIn([q])
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    host.asked.length = 0
    /* This session wrote here, so it already knows the module: no introduction. */
    fireEvent.click(within(screen.getByRole('region', { name: 'Questions waiting' })).getByRole('button', { name: 'SQLite' }))
    await settle()
    const sends = host.asked.filter((one) => one.method !== 'messages.mine')
    expect(sends).toEqual([{ method: 'messages.say', params: { to: { session: { module: 'kehikot.claude', session: 'sess-1' } }, body: 'SQLite', replyTo: q.id, thread: 'db' } }])
    expect(host.activity.at(-1)).toEqual([])
    expect(screen.queryByRole('region', { name: 'Questions waiting' })).toBeNull()
  })

  test('an answer the host declines says why on the question that was pressed, and the question stays waiting (#834)', async () => {
    /* The host sends nothing as the person until they allowed it: `messages.say` comes back declined, nothing kept. */
    const q = message({ kind: 'question', choices: ['Postgres', 'SQLite'], body: 'Which database?' })
    const host = standIn([q], [], () => ({ outcome: 'declined', why: 'The person has not allowed this module to send messages as them: they turn it on in its settings, in this host. Nothing was sent.' }))
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    const card = () => screen.getByRole('article', { name: 'Question from Claude' })
    fireEvent.click(within(card()).getByRole('button', { name: 'SQLite' }))
    await settle()
    /* Said where the press was — the card is all a container folded small shows — not only under the composer. */
    expect(within(card()).getByRole('alert').textContent).toBe(`Your answer was not sent. ${NOT_ALLOWED}`)
    expect(within(card()).getByRole('button', { name: 'SQLite' })).toBeTruthy()
    expect(host.activity.at(-1)).toEqual([expect.objectContaining({ id: `question-${q.id}` })])
  })

  test('an answer that could not be sent at all says so on its question', async () => {
    const q = message({ kind: 'question', choices: ['Yes', 'No'], body: 'Ship it?' })
    const host = standIn([q], [], () => {
      throw new Error('The host did not answer.')
    })
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    const card = () => screen.getByRole('article', { name: 'Question from Claude' })
    fireEvent.click(within(card()).getByRole('button', { name: 'Yes' }))
    await settle()
    expect(within(card()).getByRole('alert').textContent).toBe('Your answer was not sent. The host did not answer.')
  })

  test('the first word to a session that never wrote here is preceded by the introduction, once', async () => {
    const said = message({ from: { module: ID, name: 'Agent Questions', session: null, place: { epic: null, parts: [], kehikko: null }, person: true }, to: { session: { module: 'kehikot.vibe', session: 'v-1' } }, body: 'Are you there?' })
    const host = standIn([said])
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /^kehikot\.vibe/ }))
    await settle()
    const write = (text: string) => {
      fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: text } })
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    }
    host.asked.length = 0
    write('Please rebase')
    await settle()
    write('And run the tests')
    await settle()
    const sends = host.asked.filter((one) => one.method !== 'messages.mine')
    expect(sends.map((one) => one.method)).toEqual(['messages.post', 'messages.say', 'messages.say'])
    expect(sends[0]!.params).toEqual({ to: { session: { module: 'kehikot.vibe', session: 'v-1' } }, once: true, body: INTRO })
    expect(sends[1]!.params).toEqual({ to: { session: { module: 'kehikot.vibe', session: 'v-1' } }, body: 'Please rebase' })
    expect(host.notes).toContainEqual({ sessions: [`kehikot.vibe\u0000v-1`] })
  })

  test('announces itself once at its kehikko when placed', async () => {
    const host = standIn([])
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    const posts = host.asked.filter((one) => one.method === 'messages.post')
    expect(posts).toEqual([{ method: 'messages.post', params: { to: { place: { kehikko: 'writing' } }, once: true, body: INTRO } }])
    expect(host.notes).toContainEqual({ places: ['writing'] })
  })

  test('a typed message to everyone goes to the project', async () => {
    const host = standIn([])
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    const to = screen.getByRole('combobox', { name: 'To' }) as HTMLSelectElement
    const everyone = [...to.options].findIndex((one) => one.textContent === 'Every session in the project')
    fireEvent.change(to, { target: { value: String(everyone) } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'Lunch break' } })
    host.asked.length = 0
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await settle()
    expect(host.asked.filter((one) => one.method === 'messages.say')).toEqual([{ method: 'messages.say', params: { to: { project: true }, body: 'Lunch break' } }])
  })

  test('a refusal because the person has not allowed it says where to turn it on', async () => {
    const host = standIn([message({ kind: 'question', choices: ['Yes', 'No'], body: 'Merge?' })])
    host.bridge.request = (async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'messages.say') return { outcome: 'declined', id: null, why: 'The person has not allowed this module to send messages as them.' }
      if (method === 'messages.mine') return { messages: host.kept.filter((one) => one.id > ((params.since as number) ?? 0)), more: 0 }
      return { outcome: 'sent', id: 999, why: '' }
    }) as Bridge['request']
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    fireEvent.click(screen.getAllByRole('button', { name: 'Yes' })[0]!)
    await settle()
    expect(screen.getByRole('status').textContent).toContain('Settings › Modules › Agent Questions')
  })

  test('an answer that was not sent says why on its question, even when the container shows only it, and offers the setting (#834)', async () => {
    const q = message({ kind: 'question', choices: ['Yes', 'No'], body: 'Merge?' })
    const host = standIn([q])
    let say: { outcome: string; id: number | null; why: string } = { outcome: 'declined', id: null, why: 'The person has not allowed this module to send messages as them.' }
    const opened: unknown[] = []
    const plain = host.bridge.request
    host.bridge.request = (async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'messages.say' && say.outcome !== 'sent') return say
      if (method === 'settings.open') {
        opened.push(params)
        return { outcome: 'opened', why: '' }
      }
      return plain(method, params)
    }) as Bridge['request']
    const { container } = render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    fireEvent.click(screen.getAllByRole('button', { name: 'Yes' })[0]!)
    await settle()
    const card = container.querySelector(`[data-question="${q.id}"]`) as HTMLElement
    expect(within(card).getByRole('alert').textContent).toContain('Your answer was not sent.')
    expect(within(card).getByRole('alert').textContent).toContain('Settings › Modules › Agent Questions')
    /* Still waiting: the Inbox item stays. */
    expect((host.activity.at(-1) as unknown[]).length).toBe(1)
    fireEvent.click(within(card).getByRole('button', { name: 'Open the setting' }))
    await settle()
    expect(opened).toEqual([{ key: 'sendAsPerson' }])
    /* Another reason is said as the host said it, with no setting to open. */
    say = { outcome: 'declined', id: null, why: 'A message as the person goes only on their press in this module, and none came with it. Nothing was sent.' }
    fireEvent.click(within(card).getByRole('button', { name: 'No' }))
    await settle()
    expect(within(card).getByRole('alert').textContent).toContain('none came with it')
    expect(within(card).queryByRole('button', { name: 'Open the setting' })).toBeNull()
    /* Sent at last: the question is answered, and nothing says it was not. */
    say = { outcome: 'sent', id: 0, why: '' }
    fireEvent.click(within(card).getByRole('button', { name: 'Yes' }))
    await settle()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(host.activity.at(-1)).toEqual([])
  })
  test('every question a session asks is listed, one card and one Inbox item each, however many (#840)', async () => {
    const asked = Array.from({ length: 7 }, (_, n) => message({ kind: 'question', choices: ['Yes', 'No'], body: `Question ${n + 1}?`, thread: `intent-${n + 1}` }))
    const host = standIn(asked)
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    const waiting = screen.getByRole('region', { name: 'Questions waiting' })
    expect(within(waiting).getAllByRole('article', { name: 'Question from Claude' })).toHaveLength(7)
    for (let n = 1; n <= 7; n++) expect(within(waiting).getByText(`Question ${n}?`)).toBeTruthy()
    expect(host.activity.at(-1)).toHaveLength(7)
    expect(JSON.stringify(host.footers.at(-1))).toContain('7 questions waiting')
  })

  test('the person dismisses one question: it goes, from the page and the Inbox, and stays gone; the rest stay (#840)', async () => {
    const asked = Array.from({ length: 3 }, (_, n) => message({ kind: 'question', choices: ['Yes', 'No'], body: `Ask ${n + 1}?` }))
    const host = standIn(asked)
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    const second = screen.getByText('Ask 2?').closest('article') as HTMLElement
    const before = host.asked.length
    fireEvent.click(within(second).getByRole('button', { name: 'Dismiss' }))
    await settle()
    const waiting = screen.getByRole('region', { name: 'Questions waiting' })
    expect(within(waiting).queryByText('Ask 2?')).toBeNull()
    expect(within(waiting).getAllByRole('article')).toHaveLength(2)
    expect((host.activity.at(-1) as Array<{ id: string }>).map((one) => one.id)).toEqual([`question-${asked[0]!.id}`, `question-${asked[2]!.id}`])
    expect(host.notes).toContainEqual({ dismissed: [String(asked[1]!.id)] })
    /* Nothing is sent to the session: dismissing is the person's own tidying. */
    expect(host.asked.slice(before).some((one) => one.method === 'messages.say' || one.method === 'messages.post')).toBe(false)
    /* Opened again later, the module remembers. */
    cleanup()
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    expect(screen.queryByText('Ask 2?')).toBeNull()
    expect(screen.getByText('Ask 1?')).toBeTruthy()
  })

  test('the person dismisses what a session reported: it leaves both lists, stays gone, and the session is not told (#1029)', async () => {
    const codex = { module: 'kehikot.codex', name: 'Codex', session: 'c-1', place: { epic: 'results', parts: [], kehikko: 'writing' } }
    const reports = [message({ kind: 'report', body: 'Sorting the tests' }), message({ from: codex, kind: 'report', body: 'Writing the parser' })]
    const host = standIn(reports)
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    const before = host.asked.length
    fireEvent.click(within(screen.getByRole('region', { name: 'Working on' })).getByRole('button', { name: 'Dismiss Codex c-1' }))
    await settle()
    expect(screen.queryByText(/Writing the parser/)).toBeNull()
    expect(screen.getByRole('region', { name: 'Working on' }).textContent).toContain('Sorting the tests')
    expect(screen.getByRole('list', { name: 'Agent sessions' }).textContent).not.toContain('Codex')
    expect(JSON.stringify(host.footers.at(-1))).toContain('1 agent working')
    expect(host.notes).toContainEqual({ dismissed: [String(reports[1]!.id)] })
    expect(host.asked.slice(before).some((one) => one.method === 'messages.say' || one.method === 'messages.post')).toBe(false)
    /* From the list of sessions too; then both are empty, and the page opened again remembers. */
    fireEvent.click(within(screen.getByRole('list', { name: 'Agent sessions' })).getByRole('button', { name: /^Dismiss Claude/ }))
    await settle()
    cleanup()
    render(<Orchestrator bridge={host.bridge} store={host.store} view="all" now={() => NOW} />)
    await settle()
    expect(screen.queryByText(/Sorting the tests/)).toBeNull()
    expect(screen.getByText(/Nothing new from your agent sessions/)).toBeTruthy()
  })

  test('a card leaves when the host says its session has ended; the session stays in the list (#1029)', async () => {
    const report = message({ kind: 'report', body: 'Sorting the tests' })
    const host = standIn([report])
    render(<Orchestrator bridge={{ ...host.bridge, visible: true }} store={host.store} view="all" now={() => NOW} safetyMs={20} />)
    await settle()
    expect(screen.getByRole('region', { name: 'Working on' }).textContent).toContain('Sorting the tests')
    host.ended.push({ module: 'kehikot.claude', session: report.from.session!, at: new Date(NOW).toISOString() })
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 60)))
    expect(screen.queryByRole('region', { name: 'Working on' })?.textContent ?? '').not.toContain('Sorting the tests')
    expect(screen.getByRole('list', { name: 'Agent sessions' }).textContent).toContain('Claude')
  })

  test('reads again only when the host’s news of messages moves: once per burst, never for the same news, and not while hidden', async () => {
    const opening = message({ body: 'first' })
    const host = standIn([opening])
    const reads = () => host.asked.filter((one) => one.method === 'messages.mine').length
    const shown = { ...host.bridge, visible: true }
    const hidden = { ...host.bridge, visible: false }
    /* One clock for every render, as the page's own `Date.now` is. */
    const clock = () => NOW
    const page = (news: string, visible: boolean) => <Orchestrator bridge={visible ? shown : hidden} news={news} store={host.store} view="all" now={clock} />
    const { rerender } = render(page('messages * 1', true))
    await settle()
    const first = reads()
    expect(first).toBe(1)
    /* Nothing moved: no read, however long it stays on screen. */
    rerender(page('messages * 1', true))
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 120)))
    expect(reads()).toBe(first)
    /* A burst of news is one read, and the new message is drawn. */
    host.kept.push(message({ body: 'second' }))
    rerender(page('messages * 2', true))
    rerender(page('messages * 3', true))
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 120)))
    await settle()
    expect(reads()).toBe(first + 1)
    /* Only what is new since the last message read is asked for. */
    expect(host.asked.filter((one) => one.method === 'messages.mine').at(-1)?.params).toEqual({ since: opening.id })
    /* Hidden: news waits, and is read once when the page is shown again. */
    rerender(page('messages * 4', false))
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 120)))
    expect(reads()).toBe(first + 1)
    rerender(page('messages * 4', true))
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 120)))
    expect(reads()).toBe(first + 2)
  })

  test('a message whose news was lost is still read: the safety net, while on screen, and never while hidden', async () => {
    const opening = message({ body: 'first' })
    const host = standIn([opening])
    const reads = () => host.asked.filter((one) => one.method === 'messages.mine').length
    const clock = () => NOW
    const page = (visible: boolean) => (
      <Orchestrator bridge={{ ...host.bridge, visible }} news="messages * 1" store={host.store} view="all" now={clock} safetyMs={60} />
    )
    /* Hidden: no clock runs at all. */
    const { rerender } = render(page(false))
    await settle()
    const opened = reads()
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 200)))
    expect(reads()).toBe(opened)
    /* On screen, a message lands and its push is lost: the news stamp stays where it was. */
    rerender(page(true))
    const lost = message({ body: 'pushed but never announced' })
    host.kept.push(lost)
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 200)))
    await settle()
    expect(reads()).toBeGreaterThan(opened)
    /* It was read: the page now asks only for what came after it (or after something newer still). */
    const since = host.asked.filter((one) => one.method === 'messages.mine').at(-1)?.params.since
    expect(typeof since === 'number' && since >= lost.id).toBe(true)
  })
})
