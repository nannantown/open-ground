// Review R3-ui S1 / R4 S2 (2026-11-28): a held ChatGPT desk conversation always named
// the Settings recovery panel — which lists ChatGPT items only while the owner is
// signed in to the app, ChatGPT is live-connected to the account that started them,
// and work mode is off. The boot hold must pick its words from those facts
// (chatGptHoldHint), not name a panel that is empty.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type Account = 'this' | 'other' | 'signed-out' | 'unreadable'
const BASE = { account: 'this' as Account, recovery: 'uncertain' as 'uncertain' | 'invalid', workMode: false, owner: 'owner-key' as string | null, connection: 'connected', managerDesired: false }
const state = vi.hoisted(() => ({ ...{ account: 'this', recovery: 'uncertain', workMode: false, owner: 'owner-key' as string | null, connection: 'connected', managerDesired: false },
  asked: [] as { id: string; seat: unknown }[] }))
const WORKER = 'chatgpt-11111111-1111-4111-8111-111111111111'
const MANAGER = 'chatgpt-22222222-2222-4222-8222-222222222222'

vi.mock('./chatgptResponses', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chatgptResponses')>()),
  chatGptConversationRecovery: async () => state.recovery,
  chatGptHistoryAccount: async () => state.account,
}))
vi.mock('./chatgptAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chatgptAuth')>()),
  getChatGptConnection: async () => ({ state: state.connection, models: [] }),
  getChatGptAccountKey: async () => 'acct-1',
}))
vi.mock('./runtimeOwner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./runtimeOwner')>()),
  runtimeOwnerKey: async () => { if (state.owner === null) throw new Error('sign-in is required'); return state.owner },
}))
vi.mock('./store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./store')>()),
  getSettings: async () => ({ swarmProvider: 'chatgpt', lockdownMode: state.workMode, projects: [] }),
  isSwarmManualStopPersisted: async () => false,
}))
vi.mock('./swarmEnginePersistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./swarmEnginePersistence')>()),
  readEngineIntent: async () => ({ supplyDesired: true, managerDesired: state.managerDesired }),
}))
vi.mock('./swarmSessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./swarmSessions')>()),
  readSwarmSessions: async () => ({ chatgpt: { supply: { sessionId: 'chatgpt-held', cwd: '/proj' }, manager: { sessionId: MANAGER, cwd: '/proj' } } }),
}))
vi.mock('./swarmWorkerRoster', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./swarmWorkerRoster')>()),
  readRoster: async () => [{ sessionId: WORKER, worktree: '/wt/w1', taskId: 'card-1' }],
}))
vi.mock('./runtimeActionReceipts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./runtimeActionReceipts')>()),
  listUncertainRuntimeActions: async () => [],
}))
vi.mock('./savedWorkHold', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./savedWorkHold')>()),
  savedWorkHolds: async () => [],
  askAboutHeldOperation: async (_p: string, op: { id: string; seat: unknown }) => { state.asked.push({ id: op.id, seat: op.seat }); return { deduped: false } },
}))

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { savedSwarmRuntimeHold } from './swarmRuntimeTransition'
import { listChatGptUncertainActions } from './chatgptResponses'
import { CHATGPT_REVIEW_HOLD_HINT, CHATGPT_SIGN_IN_HOLD_HINT, CHATGPT_UNREADABLE_HOLD_HINT, OWNER_REVIEW_WHERE } from './savedWorkHold'

describe('a held ChatGPT president conversation at boot', () => {
  beforeEach(() => { Object.assign(state, BASE); state.asked = [] })

  it('names the Settings panel while that panel can list it', async () => {
    expect(await savedSwarmRuntimeHold('/proj', 'supply')).toContain(CHATGPT_REVIEW_HOLD_HINT)
  })
  it.each([
    ['the history is another account\'s', { account: 'other', recovery: 'invalid' }],
    ['ChatGPT is signed out', { account: 'signed-out' }],
    ['work mode is on', { workMode: true }],
    ['the ChatGPT token expired (credentials stored, connection not live)', { connection: 'error' }],
    // (runtimeOwnerKey also throws without the owner role — one case covers both)
    ['the owner is not signed in to the app', { owner: null }],
  ] as const)('names the conditions instead when %s', async (_what, over) => {
    Object.assign(state, over)
    const reason = await savedSwarmRuntimeHold('/proj', 'supply')
    expect(reason).toContain(CHATGPT_SIGN_IN_HOLD_HINT)
    expect(reason).not.toContain(CHATGPT_REVIEW_HOLD_HINT)
  })
  // Owner decision 2026-11-29: a history nothing can read had no door at all (these
  // words promised none). It gets the inbox question, and the words name the inbox.
  it('for a history it cannot read: asks the owner in the inbox and names it', async () => {
    Object.assign(state, { account: 'unreadable', recovery: 'invalid' })
    const reason = await savedSwarmRuntimeHold('/proj', 'supply')
    expect(reason).toContain(CHATGPT_UNREADABLE_HOLD_HINT)
    expect(reason).toContain(OWNER_REVIEW_WHERE)
    expect(state.asked).toEqual([{ id: 'chatgpt-held', seat: { role: 'supply' } }])
  })
  it('an unfinished call (the Settings panel is its door) raises no inbox question', async () => {
    expect(await savedSwarmRuntimeHold('/proj', 'supply')).toContain(CHATGPT_REVIEW_HOLD_HINT)
    expect(state.asked).toEqual([])
  })
})

// R-B3 for ChatGPT (2026-11-29). Until then any held ChatGPT history held whichever
// actor asked: one ChatGPT WORKER's stuck conversation stopped the whole project's
// engine, and the commander's stopped the commander. Only the president's own
// conversation waits; the worker's card is parked by the engine and the commander
// opens fresh — each with its ONE question in the owner's inbox (R-B4).
describe('a held ChatGPT worker or commander conversation holds only itself', () => {
  beforeEach(() => { Object.assign(state, BASE); state.asked = [] })

  it.each([
    ['an unfinished call', { recovery: 'uncertain' }],
    ['another account\'s history', { recovery: 'invalid', account: 'other' }],
    ['a history it cannot read', { recovery: 'invalid', account: 'unreadable' }],
  ] as const)('a worker\'s (%s): the engine resumes, and the owner is asked about that worker\'s card', async (_what, over) => {
    Object.assign(state, over)
    expect(await savedSwarmRuntimeHold('/proj', 'engine')).toBeNull()
    expect(state.asked).toEqual([{ id: WORKER, seat: { role: 'worker', taskId: 'card-1' } }])
  })
  it('the commander\'s: the commander is not held, and the owner is asked about it', async () => {
    state.managerDesired = true
    expect(await savedSwarmRuntimeHold('/proj', 'manager')).toBeNull()
    expect(state.asked).toEqual([{ id: MANAGER, seat: { role: 'manager' } }])
  })
  it('while ChatGPT is signed out (every history reads invalid) nobody is asked about anything', async () => {
    Object.assign(state, { recovery: 'invalid', account: 'signed-out', managerDesired: true })
    expect(await savedSwarmRuntimeHold('/proj', 'engine')).toBeNull()
    expect(await savedSwarmRuntimeHold('/proj', 'manager')).toBeNull()
    expect(state.asked).toEqual([])
  })
})

// Found with the owner's decision (2026-11-29): one saved history the panel could not
// read made the whole list throw, so Settings' recovery panel showed nothing at all —
// not even the conversations it CAN review. A damaged history's door is the inbox.
describe('the Settings recovery list with one damaged ChatGPT history', () => {
  // The suite-wide pin (src/test/setup-home.ts) is restored, never deleted: an unset
  // OPENGROUND_HOME resolves to the real ~/.openground.
  const prevHome = process.env.OPENGROUND_HOME
  let home = ''
  beforeEach(async () => { home = await realpath(await mkdtemp(join(tmpdir(), 'og-chatgpt-list-'))); process.env.OPENGROUND_HOME = home })
  afterEach(async () => { await rm(home, { recursive: true, force: true }); if (prevHome !== undefined) process.env.OPENGROUND_HOME = prevHome })

  it('still lists the conversations it can review', async () => {
    const dir = join(home, 'chatgpt', 'conversations')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `${WORKER}.json`), JSON.stringify({ version: 1, accountKey: 'acct-1', input: [
      { type: 'function_call', namespace: 'openground', name: 'Bash', call_id: 'call_1', arguments: '{}' }] }))
    await writeFile(join(dir, `${MANAGER}.json`), '{"version":1, damaged')
    expect(await listChatGptUncertainActions()).toEqual([{ conversationId: WORKER, callId: 'call_1', tool: 'Bash' }])
  })
})
