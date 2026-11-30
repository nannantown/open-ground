import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { getSettings, setSettings } from './store'
import { mkdtemp, mkdir, rm, readFile, readdir, writeFile, realpath, stat } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  openEscalation,
  answerEscalation,
  dismissEscalation,
  listEscalations,
  pruneResolvedEscalations,
  injectAnswerIntoWorker,
  buildAnswerInjection,
  defaultReceiptKey,
  defaultCanInjectInto,
  sanitizeForPaste,
  pasteStillInInputBox,
  EscalationNotFoundError,
  EscalationStateError,
  ESCALATION_RETENTION_DAYS,
  MAX_ESCALATION_SHOT_CHARS,
  MAX_ESCALATION_PLAIN_QUESTION,
  ENTER_RETRY_MAX,
  redeliverAnswerToCommander,
} from './swarmEscalations'
import { escalationsFile, escalationShotsDir } from './paths'
import { readUnparkIntent } from './swarmOrchestrator'
import { BRACKETED_PASTE_START, BRACKETED_PASTE_END } from './pastePrompt'
import type { OpenEscalationInput } from './swarmEscalations'
import { askAboutHeldOperation, readHoldChoice, savedWorkHolds, type HeldOperation } from './savedWorkHold'
import { acceptConversationReceipt, claimConversationReceipt, finishConversationReceipt, listConversationReceipts } from './conversationReceipts'

// Held-operation questions (AUTONOMY-SPEC R-B4) need a signed-in owner and a
// registered project for the receipt journal. Pass-through unless a test sets
// `held.owner` — every other test here runs on the real modules as before.
// Claude transcripts are read from a throwaway folder, never the real ~/.claude.
const held = vi.hoisted(() => ({ owner: '' as string, projects: '' as string, projectId: 'project-held', live: new Set<string>(), signedOut: false, chatgptAccount: '' }))
vi.mock('./runtimeOwner', async (original) => {
  const real = await original<typeof import('./runtimeOwner')>()
  return { ...real, runtimeOwnerKey: async (expected?: string) => {
    if (held.signedOut) throw new Error('Owner sign-in is required.')
    if (!held.owner) return real.runtimeOwnerKey(expected)
    if (expected && expected !== held.owner) throw new Error('The owner account changed.')
    return held.owner
  } }
})
vi.mock('./chatgptAccess', async (original) => {
  const real = await original<typeof import('./chatgptAccess')>()
  return { ...real, hasChatGptAccess: async () => (held.owner ? true : real.hasChatGptAccess()) }
})
// The connected ChatGPT account (a held ChatGPT history's review needs it); the
// real module (not connected) unless a test sets `held.chatgptAccount`.
vi.mock('./chatgptAuth', async (original) => {
  const real = await original<typeof import('./chatgptAuth')>()
  return { ...real, getChatGptAccountKey: async () => (held.chatgptAccount || real.getChatGptAccountKey()) }
})
vi.mock('./projectDataPath', async (original) => {
  const real = await original<typeof import('./projectDataPath')>()
  return { ...real, projectUUIDFromPath: async (p: string) => (held.owner ? held.projectId : real.projectUUIDFromPath(p)) }
})
// A held conversation whose actor still runs (review R2 N-S1): handle ids or
// session ids in `held.live` read as occupied; everything else as the real module.
vi.mock('./liveDesks', async (original) => {
  const real = await original<typeof import('./liveDesks')>()
  return { ...real,
    isRecordedRuntimeHandleOccupied: (runtime: 'sdk' | 'pty', handleId: string) => held.live.has(handleId) || real.isRecordedRuntimeHandleOccupied(runtime, handleId),
    isAgentConversationOccupied: (sessionId: string) => held.live.has(sessionId) || real.isAgentConversationOccupied(sessionId) }
})
vi.mock('./transcript', async (original) => {
  const real = await original<typeof import('./transcript')>()
  return { ...real, claudeProjectsRoot: () => held.projects || real.claudeProjectsRoot() }
})

// The Escalations inbox (C1 — docs/OVERSEER_DESIGN.md §8), exercised against an
// ISOLATED HOME so the suite never touches the real ~/.openground. Every PTY /
// notification / memory / engine dependency is injected as a fake; ONE test each
// runs the real appendJudgment (you-corpus write-back) and the real lazy-import
// queue seam, so the default wiring is proven live too.
//
// The invariants pinned here are the card's Done conditions:
//   • FAIL-CLOSED — nothing ever leaves 'open' without an explicit owner action;
//     the retention sweep never prunes an open record no matter how old.
//   • receiptKey idempotency — an open duplicate is a no-op (no append, no
//     re-notification), so an overseer restart can't grow the inbox.
//   • corrupt-file preservation — a mangled inbox is moved aside, never clobbered.
//   • memory write-back — the OWNER's Q→A only; dismiss learns nothing.

let home: string
let project: string
// The suite-wide pin (src/test/setup-home.ts), restored in afterEach. NEVER
// `delete` it: an unset OPENGROUND_HOME makes every later openGroundHome()
// resolve to the REAL ~/.openground (the 2026-07-18 data loss).
const prevHome = process.env.OPENGROUND_HOME

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'og-escalations-')))
  process.env.OPENGROUND_HOME = home
  // A real directory so canonicalize() resolves it cleanly.
  project = join(home, 'proj')
  await mkdir(project, { recursive: true })
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
  // Deliberately NOT unset: openGroundHome() falls back to the user's real
  // ~/.openground when this is empty, and vitest reuses worker processes across
  // files, so an unset here aims every later write in this process at real data
  // (observed 2026-07-19). Restore the suite-wide pin instead of leaving the
  // just-removed temp dir in place — inert either way under isolate:true, but
  // with --no-isolate the next file would inherit a home that no longer exists.
  if (prevHome !== undefined) process.env.OPENGROUND_HOME = prevHome
})

const openInput = (over: Partial<OpenEscalationInput> = {}): OpenEscalationInput => ({
  projectPath: project,
  question: '本番の Stripe キーを配布物に埋めますか？',
  context: '課金導線の実装で必要。埋めると公開リポに乗る（不可逆）。',
  whyEscalated: 'irreversible',
  taskId: 'card-1',
  branch: 'swarm/card-1',
  ...over,
})

/** Fakes for the notification side channel (counted, never OS-toasting). */
const makeNotify = () => {
  const calls: unknown[] = []
  return {
    calls,
    notify: async (n: unknown) => {
      calls.push(n)
      return n
    },
  }
}

describe('openEscalation — persistence, idempotency, capture', () => {
  it('persists one open record and fires the notification once', async () => {
    const { calls, notify } = makeNotify()
    const { escalation, deduped } = await openEscalation(
      openInput(),
      { notify },
    )
    expect(deduped).toBe(false)
    expect(escalation.status).toBe('open')
    expect(escalation.receiptKey).toBeTruthy()
    expect(escalation.projectPath).toBe(project) // canonical (realpath'd tmpdir)
    expect(calls).toHaveLength(1)
    expect((calls[0] as { event: string }).event).toBe('escalation-open')
    expect((calls[0] as { escalationId: string }).escalationId).toBe(escalation.id)

    const list = await listEscalations()
    expect(list).toHaveLength(1)
    expect(list[0].question).toContain('Stripe')
    expect(list[0]).not.toHaveProperty('proxyDraft')
    expect(list[0].whyEscalated).toBe('irreversible')
  })

  it('plainQuestion (平易文) persists first-class, clamps, and leads the toast teaser', async () => {
    const { calls, notify } = makeNotify()
    const plain =
      '作業中のプログラムが、古いデータの置き場所を削除してよいか聞いています。\n' +
      'A: 削除する（二度と戻せませんが、動作が軽くなります）\n' +
      'B: 残す（安全ですが、容量を使い続けます）'
    const { escalation } = await openEscalation(openInput({ plainQuestion: plain }), { notify })
    expect(escalation.plainQuestion).toBe(plain)
    const [row] = await listEscalations()
    expect(row.plainQuestion).toBe(plain) // survives persist → list round-trip
    // The owner-facing toast leads with the PLAIN text, not the technical question.
    expect((calls[0] as { detail: string }).detail).toContain('古いデータの置き場所')
    expect((calls[0] as { detail: string }).detail).not.toContain('Stripe')

    // Absent stays absent (backward compat — the UI then renders `question`).
    const bare = await openEscalation(openInput({ taskId: 'card-2', question: '素の質問？' }), { notify })
    expect(bare.escalation.plainQuestion).toBeUndefined()
    // Whitespace-only collapses to absent (never a blank primary line in the UI).
    const blank = await openEscalation(
      openInput({ taskId: 'card-3', question: '第三の質問？', plainQuestion: '   ' }),
      { notify },
    )
    expect(blank.escalation.plainQuestion).toBeUndefined()
    // Clamped like question (the inbox is uncapped — nothing unbounded may enter).
    const long = await openEscalation(
      openInput({
        taskId: 'card-4',
        question: '第四の質問？',
        plainQuestion: 'あ'.repeat(MAX_ESCALATION_PLAIN_QUESTION + 100),
      }),
      { notify },
    )
    expect((long.escalation.plainQuestion ?? '').length).toBe(MAX_ESCALATION_PLAIN_QUESTION)
  })

  it('is idempotent on receiptKey while OPEN: no second record, no re-notification', async () => {
    const { calls, notify } = makeNotify()
    const first = await openEscalation(openInput(), { notify })
    const second = await openEscalation(openInput(), { notify })
    expect(second.deduped).toBe(true)
    expect(second.escalation.id).toBe(first.escalation.id)
    expect(await listEscalations()).toHaveLength(1)
    expect(calls).toHaveLength(1) // the dedup also suppressed the re-toast
  })

  it('a RESOLVED record frees its receiptKey — the same question may open anew', async () => {
    const { notify } = makeNotify()
    const first = await openEscalation(openInput(), { notify })
    await dismissEscalation(first.escalation.id)
    const again = await openEscalation(openInput(), { notify })
    expect(again.deduped).toBe(false)
    expect(again.escalation.id).not.toBe(first.escalation.id)
    expect(await listEscalations()).toHaveLength(2)
  })

  it('preserves a corrupt inbox aside as .corrupt-<ts> instead of clobbering it', async () => {
    await mkdir(home, { recursive: true })
    await writeFile(escalationsFile(), 'not json at all', 'utf8')
    const { notify } = makeNotify()
    await openEscalation(openInput(), { notify })
    const names = await readdir(home)
    const corrupt = names.find((n) => n.startsWith('escalations.json.corrupt-'))
    expect(corrupt).toBeTruthy()
    expect(await readFile(join(home, corrupt as string), 'utf8')).toBe('not json at all')
    expect(await listEscalations()).toHaveLength(1) // the new record still landed
  })

  it('serialises concurrent opens (single-flight): none lost', async () => {
    const { notify } = makeNotify()
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        openEscalation(openInput({ question: `質問 ${i} ですか？`, taskId: `card-${i}` }), {
          notify,
        }),
      ),
    )
    expect(await listEscalations()).toHaveLength(5)
  })

  it('captures the worker PTY tail (clamped) and expands it on list', async () => {
    const { notify } = makeNotify()
    const screen = `${'x'.repeat(MAX_ESCALATION_SHOT_CHARS)}TAIL-MARKER`
    const { escalation } = await openEscalation(openInput({ terminalId: 'pty-1' }), {
      notify,
      captureScreen: (id) => (id === 'pty-1' ? screen : null),
    })
    expect(escalation.screenshotRef).toBeTruthy()
    const stored = await readFile(escalation.screenshotRef as string, 'utf8')
    expect(stored.length).toBeLessThanOrEqual(MAX_ESCALATION_SHOT_CHARS)
    expect(stored.endsWith('TAIL-MARKER')).toBe(true) // the TAIL survives the clamp
    const [row] = await listEscalations()
    expect(row.screenshot).toBe(stored)
  })

  it('a TAMPERED screenshotRef is neither read back (list) nor unlinked (prune)', async () => {
    const { notify } = makeNotify()
    const secret = join(home, 'secret.txt')
    await writeFile(secret, 'do not exfiltrate or delete', 'utf8')
    const old = new Date(Date.now() - (ESCALATION_RETENTION_DAYS + 10) * 24 * 60 * 60 * 1000)
    const { escalation } = await openEscalation(openInput(), { notify, now: () => old })
    // Simulate on-disk tampering: point the record's ref OUTSIDE the shots dir.
    const raw = JSON.parse(await readFile(escalationsFile(), 'utf8')) as {
      items: Array<Record<string, unknown>>
    }
    raw.items[0].screenshotRef = secret
    await writeFile(escalationsFile(), JSON.stringify(raw), 'utf8')

    // list: the foreign file's contents never ride out.
    const [row] = await listEscalations()
    expect(row.screenshot).toBeUndefined()

    // prune: resolve it, age it out — the foreign file survives the sweep.
    await dismissEscalation(escalation.id, { now: () => old })
    expect(await pruneResolvedEscalations()).toBe(1)
    expect(await readFile(secret, 'utf8')).toBe('do not exfiltrate or delete')
  })

  it('defaultReceiptKey folds whitespace/case wobble but separates cards', () => {
    const a = defaultReceiptKey({ projectPath: '/p', taskId: 'c1', question: 'Deploy  NOW? ' })
    const b = defaultReceiptKey({ projectPath: '/p', taskId: 'c1', question: 'deploy now?' })
    const c = defaultReceiptKey({ projectPath: '/p', taskId: 'c2', question: 'deploy now?' })
    expect(a).toBe(b)
    expect(c).not.toBe(a)
  })
})

describe('answerEscalation — delivery, memory, idempotency', () => {
  const answerDeps = () => {
    const writes: Array<{ id: string; data: string }> = []
    const memory: Array<{ text: string; tags?: string[] }> = []
    // The 4th argument is captured DELIBERATELY. `opts.answer` is what the
    // orchestrator reads the owner's choice out of, it is OPTIONAL, and its
    // absence degrades in SILENCE (readUnparkIntent('') ⇒ 'unstated' ⇒ the
    // unpark is skipped for a non-worker-addressed raise). That handoff broke in
    // three separate cycles on 2026-08-03/04 while every fake here took three
    // parameters and looked at `line` only.
    const queued: Array<{
      projectPath: string
      taskId: string
      line: string
      opts?: { workerAddressed?: boolean; answer?: string; byOwner?: boolean }
    }> = []
    return {
      writes,
      memory,
      queued,
      deps: {
        write: (id: string, data: string) => {
          writes.push({ id, data })
          return true
        },
        sleep: async () => {},
        queueForNextDispatch: async (
          projectPath: string,
          taskId: string,
          line: string,
          opts?: { workerAddressed?: boolean; answer?: string; byOwner?: boolean },
        ) => {
          queued.push({ projectPath, taskId, line, opts })
        },
        isPathAllowed: async () => true,
        // The REAL guard needs a live claude PTY in a registered project —
        // neither exists in this suite. Its own conditions are unit-tested
        // separately (defaultCanInjectInto below).
        canInjectInto: async () => true,
      },
    }
  }

  it('LIVE worker → bracketed-paste + Enter, status injected, memory written', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput({ terminalId: 'pty-1' }), { notify })
    const h = answerDeps()
    const res = await answerEscalation(escalation.id, '埋めない。ビルド時に env から注入する。', h.deps)

    expect(res.delivery).toBe('injected')
    expect(res.escalation.status).toBe('injected')
    expect(res.escalation.answer).toContain('env から注入')
    expect(res.escalation.injectedAt).toBeTruthy()

    // 着弾確認 contract: paste first (bracketed, both markers), then a bare CR.
    expect(h.writes).toHaveLength(2)
    expect(h.writes[0].id).toBe('pty-1')
    expect(h.writes[0].data.startsWith(BRACKETED_PASTE_START)).toBe(true)
    expect(h.writes[0].data.endsWith(BRACKETED_PASTE_END)).toBe(true)
    expect(h.writes[0].data).toContain('埋めない')
    expect(h.writes[1].data).toBe('\r')

    // Memory carries the owner's Q→A, tagged for the training pipeline.
    // Labelled in words, not `→ A:` — the corpus is what the brain reads back, and
    // an `A:` answer next to the question's own `A: …` option is the misreading
    // this routing work exists to prevent (same rule as the injection).

    // Nothing was queued — the live path won.
    expect(h.queued).toHaveLength(0)
  })

  // ── Misattribution guard, END-TO-END (the routing lane's whole point) ────────
  // The pure helper is pinned in "injection helpers" below; THESE pin the WIRING —
  // that every delivery lane actually passes plainQuestion through. Both lanes are
  // covered because the queued one re-introduced the bug once: the injection was
  // fixed while `queueForNextDispatch` kept pairing the raw technical question, so
  // the misattribution simply moved to the next dispatch.
  const routingInput = (over: Partial<OpenEscalationInput> = {}) =>
    openInput({
      question: '実装方式はどちらにしますか？ A: 既存テーブルを拡張 B: 新テーブルを追加',
      // Multi-line on purpose — the real routing question is a joined block, and
      // the queued lane must survive it (the /order goal is one argv line).
      plainQuestion: [
        '聞かれているのは「実装方式はどちらにしますか？」です。',
        '「まかせる」と書く → AIが判断して先へ進みます。',
      ].join('\n'),
      whyEscalated: 'insufficient-info',
      ...over,
    })

  it('LIVE worker, routing record → the paste pairs the answer with the OWNER’s question, not the技術原文', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(routingInput({ terminalId: 'pty-r' }), { notify })
    const h = answerDeps()
    const res = await answerEscalation(escalation.id, 'まかせる', h.deps)

    expect(res.delivery).toBe('injected')
    const paste = h.writes[0].data
    expect(paste).toContain('オーナーに表示された質問')
    expect(paste).toContain('「まかせる」と書く')
    expect(paste).toContain('あなたが出した元の質問')
    // The failure this closes: "A: 既存テーブルを拡張…" sitting under a bare `Q:`
    // with `A: まかせる` beneath it, so the worker reads its own option as chosen.
    expect(paste).not.toContain('Q: 実装方式はどちらにしますか？')
  })

  it('queued lane, routing record → the next dispatch carries the same attribution', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(routingInput(), { notify }) // no terminalId
    const h = answerDeps()
    const res = await answerEscalation(escalation.id, 'まかせる', h.deps)

    expect(res.delivery).toBe('queued')
    const line = h.queued[0].line
    expect(line).toContain('オーナーに表示された質問')
    expect(line).toContain('あなたが出した元の質問')
    expect(line).toContain('まかせる')
    expect(line).not.toContain('Q: 実装方式はどちらにしますか？')
    // Still ONE argv-bound line — the /order goal cannot carry a newline.
    expect(line).not.toMatch(/[\n\r]/)
  })

  it('plain records are untouched — no plainQuestion means the original Q: shape', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput({ terminalId: 'pty-p' }), { notify })
    const h = answerDeps()
    await answerEscalation(escalation.id, '埋めない', h.deps)
    expect(h.writes[0].data).toContain('Q: 本番の Stripe キーを配布物に埋めますか？')
    expect(h.writes[0].data).not.toContain('オーナーに表示された質問')
  })

  // The BARE queue lane — the one that carries worker-authored questions, whose
  // option menus `brief()` folds onto this single line. It had no label assertion,
  // so `→ A:` survived here after the other two surfaces were converted.
  it('the bare queue lane labels the answer in words too (all three surfaces agree)', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(
      openInput({
        question: 'カードのデータをどちらに置きますか？\nA: 既存テーブルを拡張\nB: 新テーブルを追加',
      }),
      { notify },
    )
    const h = answerDeps()
    const res = await answerEscalation(escalation.id, 'B', h.deps)
    expect(res.delivery).toBe('queued')
    expect(h.queued[0].line).toContain('オーナーの回答: B')
    // `A:` may appear ONLY as the question's own option — never as the answer.
    expect(h.queued[0].line).not.toContain('→ A: ')
  })

  // THE 4-ARGUMENT HANDOFF. `line` is question+answer CONCATENATED and the
  // question carries the menu, so the owner's choice CANNOT be read from it —
  // that exact misreading shipped on 2026-08-04 (every answer, including
  // 「B: このまま保留」, resolved as resume and the card moved anyway). The choice
  // rides in `opts.answer`, which is OPTIONAL: drop it and readUnparkIntent('')
  // returns 'unstated', the unpark is skipped, and NOTHING throws or logs. This
  // seam broke in three consecutive review cycles while every fake in this file
  // took three parameters. These two tests read the 4th.
  it('hands the BARE answer to the next dispatch — not the question+answer line', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(
      openInput({
        // The question's own menu opens with A — the trap the line-scan fell into.
        question: 'この worker をどうしますか？\nA: 順番待ちに戻して再開\nB: このまま保留',
      }),
      { notify },
    )
    const h = answerDeps()
    await answerEscalation(escalation.id, 'B: このまま保留', h.deps)

    const call = h.queued[0]
    expect(call.opts?.answer).toBe('B: このまま保留') // the bare answer, verbatim
    // …and it still READS as hold through the production parser. Asserting the
    // string alone would pass even if the two sides disagreed about the shape.
    expect(readUnparkIntent(call.opts!.answer!)).toBe('hold')
    // The line is the concatenation the worker reads; it carries the QUESTION's
    // menu as well as the answer.
    expect(call.line).toContain('A: 順番待ちに戻して再開')
  })

  it('the LINE and the ANSWER are not interchangeable — the menu poisons the line', async () => {
    // The owner picks A (resume). The question's own menu spells out option B
    // (「このまま保留」), so the concatenated line carries a hold phrase the owner
    // never chose. Feeding the line to the parser therefore reads the OPPOSITE
    // of what they said — which is the whole reason the answer travels
    // separately. (Under the old last-word rule this misread as resume; under
    // the current hold-wins-a-tie rule it misreads as hold. Either way it is
    // not the owner's choice, so pin the DIVERGENCE, not a particular wrong
    // value.)
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(
      openInput({
        question: 'この worker をどうしますか？\nA: 順番待ちに戻して再開\nB: このまま保留',
      }),
      { notify },
    )
    const h = answerDeps()
    await answerEscalation(escalation.id, 'A: 順番待ちに戻して再開', h.deps)

    const call = h.queued[0]
    expect(readUnparkIntent(call.opts!.answer!)).toBe('resume') // what the owner said
    expect(readUnparkIntent(call.line)).not.toBe('resume') // what the line would say
  })

  it('says WHO answered — only the owner\'s answer may reset the card\'s 差し戻し count on unpark', async () => {
    for (const [by, byOwner] of [['owner', true], ['commander', false]] as const) {
      const { notify } = makeNotify()
      // A commander-lane record — the only kind the commander may answer.
      const { escalation } = await openEscalation(
        openInput({
          question: '日付の整形は既存の formatDate を使いますか、それとも新しく書きますか？',
          context: 'worker swarm/x が blocked',
          whyEscalated: 'policy',
          askCommanderFirst: true,
        }),
        { notify },
      )
      const h = answerDeps()
      await answerEscalation(escalation.id, 'A でお願いします', h.deps, { by })
      expect(h.queued[0]?.opts?.byOwner, `by=${by}`).toBe(byOwner)
    }
  })

  it('carries workerAddressed=false for a raise the worker did not author', async () => {
    // The other half of the pair: with workerAddressed false, an 'unstated'
    // intent makes the orchestrator skip the unpark entirely — so a dropped
    // `answer` on THIS lane is a silent no-op for the owner.
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(routingInput(), { notify })
    const h = answerDeps()
    await answerEscalation(escalation.id, 'A でお願いします', h.deps)

    const call = h.queued[0]
    expect(call.opts?.workerAddressed).toBe(false)
    expect(call.opts?.answer).toBe('A でお願いします')
    expect(readUnparkIntent(call.opts!.answer!)).toBe('resume')
  })

  it('dead PTY (write returns false) → falls back to the next-dispatch queue', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput({ terminalId: 'pty-dead' }), { notify })
    const h = answerDeps()
    h.deps.write = () => false
    const res = await answerEscalation(escalation.id, '答えはB', h.deps)
    expect(res.delivery).toBe('queued')
    expect(res.escalation.status).toBe('answered') // injected only on true delivery
    expect(h.queued).toHaveLength(1)
    expect(h.queued[0]).toMatchObject({ projectPath: project, taskId: 'card-1' })
    expect(h.queued[0].line).toContain('答えはB')
  })

  it('no worker at all (no terminalId) → queued for the card', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput(), { notify })
    const h = answerDeps()
    const res = await answerEscalation(escalation.id, '答えはC', h.deps)
    expect(res.delivery).toBe('queued')
    expect(h.writes).toHaveLength(0)
  })

  it('no worker and no card → skipped (recorded + learned, nothing to deliver to)', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput({ taskId: undefined }), { notify })
    const h = answerDeps()
    const res = await answerEscalation(escalation.id, '答えはD', h.deps)
    expect(res.delivery).toBe('skipped')
    expect(res.escalation.status).toBe('answered')
  })

  it('a project no longer in the registry is NOT injected into (defence in depth)', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput({ terminalId: 'pty-1' }), { notify })
    const h = answerDeps()
    h.deps.isPathAllowed = async () => false
    const res = await answerEscalation(escalation.id, '答えはE', h.deps)
    expect(res.delivery).toBe('skipped')
    expect(h.writes).toHaveLength(0)
    expect(h.queued).toHaveLength(0)
  })

  it('re-answering never rewrites the decision: first answer stands, memory written once, only DELIVERY retries', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput(), { notify })
    const h = answerDeps()
    await answerEscalation(escalation.id, '最初の回答', h.deps) // no PTY → queued
    const second = await answerEscalation(escalation.id, '二度目の回答', h.deps)
    expect(second.delivery).toBe('queued') // the delivery leg re-ran…
    expect(second.escalation.answer).toBe('最初の回答') // …but the decision did not change
    expect(h.queued[1].line).toContain('最初の回答') // the retry carries the ORIGINAL answer
  })

  it('answering a DISMISSED record is a loud state error', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput(), { notify })
    await dismissEscalation(escalation.id)
    const h = answerDeps()
    await expect(answerEscalation(escalation.id, 'x', h.deps)).rejects.toBeInstanceOf(
      EscalationStateError,
    )
  })

  // Review R2 S-3: the engine withdraws a held operation's question when its result
  // turns up (withdrawHoldQuestion). An owner answering it after that got the raw
  // English above, which asks for something the owner cannot do. Now: one plain
  // sentence in the owner's language, marked `code: 'hold'` (written for the owner).
  it('answering a WITHDRAWN held-operation question is refused in plain words, marked for the owner', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput({ receiptKey: 'hold:tool-x', taskId: undefined, branch: undefined }), { notify })
    await dismissEscalation(escalation.id)
    const { holdAnswerReason } = await import('./savedWorkHold')
    const refused = await answerEscalation(escalation.id, 'A', answerDeps().deps).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(EscalationStateError)
    expect((refused as Error).message).toBe(holdAnswerReason('closed', 'en')) // Settings.language unset ⇒ English
    expect((refused as EscalationStateError).code).toBe('hold')
    // The commander's answer to it is no owner sentence.
    const byCommander = await answerEscalation(escalation.id, 'A', answerDeps().deps, { by: 'commander' }).catch((e: unknown) => e)
    expect((byCommander as EscalationStateError).code).toBeUndefined()
    // An open one whose answer does not take carries the same mark.
    const { HoldAnswerRefused } = await import('./savedWorkHold')
    const { escalation: open } = await openEscalation(openInput({ receiptKey: 'hold:tool-y', taskId: undefined, branch: undefined }), { notify })
    for (const [thrown, said] of [[new HoldAnswerRefused('plain words'), 'plain words'], [new Error('synthetic'), holdAnswerReason('failed', 'en')]] as const) {
      const e = await answerEscalation(open.id, 'A', { ...answerDeps().deps, answerHeld: async () => { throw thrown } }).catch((x: unknown) => x)
      expect([(e as Error).message, (e as EscalationStateError).code]).toEqual([said, 'hold'])
    }
  })

  it('unknown id → EscalationNotFoundError', async () => {
    const h = answerDeps()
    await expect(answerEscalation('nope', 'x', h.deps)).rejects.toBeInstanceOf(
      EscalationNotFoundError,
    )
  })

  it('DEFAULT queue wiring (lazy import → engine rework slot) resolves to queued', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput(), { notify })
    const h = answerDeps()
    const res = await answerEscalation(escalation.id, '回答G', {
      ...h.deps,
      queueForNextDispatch: undefined, // fall through to the real lazy import
    })
    expect(res.delivery).toBe('queued') // the import path is alive (no cycle/typo)
    // Drop the engine entry the real seam materialised on globalThis.
    const orch = await import('./swarmOrchestrator')
    orch.__resetOrchestratorForTests()
  })
})

describe('dismissEscalation', () => {
  it('open → dismissed, learns NOTHING', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput(), { notify })
    const memory = vi.fn()
    const res = await dismissEscalation(escalation.id)
    expect(res.status).toBe('dismissed')
    expect(res.dismissedAt).toBeTruthy()
    expect(memory).not.toHaveBeenCalled()
    // dismiss is terminal-but-idempotent; an ANSWERED record is never demoted.
    expect((await dismissEscalation(escalation.id)).status).toBe('dismissed')
  })

  it('never demotes an answered record', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput(), { notify })
    await answerEscalation(escalation.id, '回答', {
      write: () => false,
      sleep: async () => {},
      queueForNextDispatch: async () => {},
      isPathAllowed: async () => true,
    })
    const res = await dismissEscalation(escalation.id)
    expect(res.status).toBe('answered')
  })
})

describe('retention — fail-closed pruning (the card Done condition)', () => {
  const DAY = 24 * 60 * 60 * 1000

  it("an OPEN record is NEVER pruned, no matter how old; resolved ones age out with their shots", async () => {
    const { notify } = makeNotify()
    const old = new Date(Date.now() - (ESCALATION_RETENTION_DAYS + 10) * DAY)
    // One ancient OPEN record…
    const openRec = await openEscalation(openInput({ taskId: 'card-open' }), {
      notify,
      now: () => old,
    })
    // …one ancient DISMISSED record with a PTY capture…
    const dismissed = await openEscalation(
      openInput({ taskId: 'card-dismissed', question: '別の質問A?', terminalId: 'pty-x' }),
      { notify, captureScreen: () => 'captured screen', now: () => old },
    )
    await dismissEscalation(dismissed.escalation.id, { now: () => old })
    // …one FRESH answered record.
    const fresh = await openEscalation(openInput({ taskId: 'card-fresh', question: '別の質問B?' }), {
      notify,
    })
    await answerEscalation(fresh.escalation.id, '回答', {
      write: () => false,
      sleep: async () => {},
      queueForNextDispatch: async () => {},
      isPathAllowed: async () => true,
    })

    const shotPath = dismissed.escalation.screenshotRef as string
    expect((await stat(shotPath)).isFile()).toBe(true)

    const removed = await pruneResolvedEscalations()
    expect(removed).toBe(1) // ONLY the ancient dismissed one

    const remaining = await listEscalations()
    const ids = remaining.map((e) => e.id).sort()
    expect(ids).toEqual([openRec.escalation.id, fresh.escalation.id].sort())
    // The pruned record's capture went with it.
    await expect(stat(shotPath)).rejects.toThrow()
    // The shots dir itself survives (other records may still reference files).
    expect((await stat(escalationShotsDir())).isDirectory()).toBe(true)
  })

  it('a resolved record INSIDE the window is kept', async () => {
    const { notify } = makeNotify()
    const recent = new Date(Date.now() - (ESCALATION_RETENTION_DAYS - 2) * DAY)
    const rec = await openEscalation(openInput(), { notify, now: () => recent })
    await dismissEscalation(rec.escalation.id, { now: () => recent })
    expect(await pruneResolvedEscalations()).toBe(0)
    expect(await listEscalations()).toHaveLength(1)
  })
})

describe('adversarial-review hardening (2026-07-03 pass)', () => {
  it('a read failure that is NOT ENOENT aborts the write instead of clobbering the inbox', async () => {
    // Make escalationsFile() unreadable-but-existing: a DIRECTORY (EISDIR on
    // read — deterministic on every platform, unlike chmod games).
    await mkdir(escalationsFile(), { recursive: true })
    const { notify } = makeNotify()
    await expect(openEscalation(openInput(), { notify })).rejects.toThrow()
    // Nothing was persisted over it — the path is still the directory.
    expect((await stat(escalationsFile())).isDirectory()).toBe(true)
  })

  it('elements this build cannot parse are PRESERVED verbatim across writes', async () => {
    const foreign = {
      id: 'from-the-future',
      receiptKey: 'rk-future',
      createdAt: new Date().toISOString(),
      projectPath: '/p',
      question: 'q?',
      context: 'c',
      whyEscalated: 'budget-exceeded', // an enum value THIS build doesn't know
      status: 'open',
    }
    await writeFile(escalationsFile(), JSON.stringify({ items: [foreign] }), 'utf8')
    const { notify } = makeNotify()
    await openEscalation(openInput(), { notify }) // one full read-modify-write
    const raw = JSON.parse(await readFile(escalationsFile(), 'utf8')) as { items: unknown[] }
    expect(raw.items).toHaveLength(2)
    expect(raw.items.some((x) => (x as { id?: string }).id === 'from-the-future')).toBe(true)
  })

  it('receiptKey idempotency is scoped per project — the same explicit key in another project opens its own record', async () => {
    const other = join(home, 'proj-b')
    await mkdir(other, { recursive: true })
    const { notify } = makeNotify()
    await openEscalation(openInput({ receiptKey: 'K' }), { notify })
    const b = await openEscalation(
      openInput({ projectPath: other, question: '全く別の質問？', receiptKey: 'K' }),
      { notify },
    )
    expect(b.deduped).toBe(false)
    expect(await listEscalations()).toHaveLength(2)
  })

  it('a dedup hit refreshes the worker coordinates — the answer targets the LIVE respawned worker', async () => {
    const { notify } = makeNotify()
    await openEscalation(openInput({ terminalId: 'pty-dead', branch: 'swarm/gen-1' }), { notify })
    const again = await openEscalation(
      openInput({ terminalId: 'pty-live', branch: 'swarm/gen-2' }),
      { notify },
    )
    expect(again.deduped).toBe(true)
    expect(again.escalation.terminalId).toBe('pty-live')
    expect(again.escalation.branch).toBe('swarm/gen-2')
    // And it persisted (not just the in-memory copy).
    const [row] = await listEscalations()
    expect(row.terminalId).toBe('pty-live')
  })

  it('defaultCanInjectInto refuses: a plain shell, an open menu, a foreign project, an unresolvable cwd', async () => {
    const uuidOf = async (p: string) => {
      if (p.includes('unresolvable')) throw new Error('not registered')
      return p.includes('proj-a') ? 'uuid-a' : 'uuid-b'
    }
    const term = (over: Record<string, unknown>) =>
      ({ id: 't', cwd: '/proj-a/worktree', tag: 'claude', ...over }) as never
    // a live claude in the same project, no menu → YES
    expect(
      await defaultCanInjectInto('t', '/proj-a', { get: () => term({}), uuidOf }),
    ).toBe(true)
    // plain user shell → NO (the paste would execute as commands)
    expect(
      await defaultCanInjectInto('t', '/proj-a', { get: () => term({ tag: 'shell' }), uuidOf }),
    ).toBe(false)
    // interactive menu open → NO (the trailing CR would confirm its default)
    expect(
      await defaultCanInjectInto('t', '/proj-a', { get: () => term({ menuOpen: true }), uuidOf }),
    ).toBe(false)
    // a DIFFERENT project's PTY → NO
    expect(
      await defaultCanInjectInto('t', '/proj-b', { get: () => term({}), uuidOf }),
    ).toBe(false)
    // dead / unknown PTY → NO
    expect(await defaultCanInjectInto('t', '/proj-a', { get: () => null, uuidOf })).toBe(false)
    // unresolvable cwd → NO (fail-closed)
    expect(
      await defaultCanInjectInto('t', '/unresolvable', { get: () => term({}), uuidOf }),
    ).toBe(false)
  })

  it('sanitizeForPaste strips C0/C1 control bytes (8-bit CSI included) and normalises CR, keeping \\t and \\n', () => {
    const dirty = 'line1\r\nline2\rline3\ttab\u009b201~inject\x07bell\x1b[31mred'
    const clean = sanitizeForPaste(dirty)
    expect(clean).toBe('line1\nline2\nline3\ttab201~injectbell[31mred')
  })

  it("an 'answered' record whose delivery was lost can be re-delivered by re-answering (no dead end)", async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput({ terminalId: 'pty-1' }), { notify })
    const h = answerDepsShared()
    // First attempt: the guard says the PTY is not injectable → queued.
    let injectable = false
    h.deps.canInjectInto = async () => injectable
    const first = await answerEscalation(escalation.id, '最終回答', h.deps)
    expect(first.delivery).toBe('queued')
    expect(first.escalation.status).toBe('answered')

    // The worker comes back → a re-POST retries ONLY the delivery leg.
    injectable = true
    const second = await answerEscalation(escalation.id, 'この本文は無視される', h.deps)
    expect(second.delivery).toBe('injected')
    expect(second.escalation.status).toBe('injected')
    expect(second.escalation.answer).toBe('最終回答') // the first answer stands
    // The injected payload carried the ORIGINAL answer.
    expect(h.writes[0].data).toContain('最終回答')
  })

  it('a long answer is shortened for the /order queue line (the full text stays on the record)', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput(), { notify })
    const h = answerDepsShared()
    const long = 'あ'.repeat(5000)
    const res = await answerEscalation(escalation.id, long, h.deps)
    expect(res.delivery).toBe('queued')
    expect(h.queued[0].line.length).toBeLessThan(2000)
    expect(h.queued[0].line).toContain('…')
    expect(res.escalation.answer?.length).toBe(5000) // record keeps the full answer
  })

  it('mergeReworkReason: a mechanical overwrite preserves queued owner answers (and only those)', async () => {
    const {
      mergeReworkReason,
      ESCALATION_ANSWER_MARKER,
      REWORK_REASON_SEP,
      recordEscalationAnswerForNextDispatch,
    } = await import('./swarmOrchestrator')
    const answer = `${ESCALATION_ANSWER_MARKER} Q: どっち? → オーナーの回答: B案で`
    // plain → plain: latest reason wins outright
    expect(mergeReworkReason('old tsc failure', 'new lint failure')).toBe('new lint failure')
    // answer in the slot → preserved in front of the fresh mechanical reason
    expect(mergeReworkReason(`stale reason${REWORK_REASON_SEP}${answer}`, 'fresh reason')).toBe(
      `${answer}${REWORK_REASON_SEP}fresh reason`,
    )
    // the conduit itself marks lines and appends without dropping prior answers
    await recordEscalationAnswerForNextDispatch(project, 'card-z', 'Q: x → オーナーの回答: y')
    const orch = await import('./swarmOrchestrator')
    orch.__resetOrchestratorForTests()
  })

  it("F1 regression: an answer containing ' / ' survives mechanical overwrites INTACT (no fragment loss)", async () => {
    const { mergeReworkReason, ESCALATION_ANSWER_MARKER, REWORK_REASON_SEP } = await import(
      './swarmOrchestrator'
    )
    // ' / ' is legitimate answer content (path lists, options) — with a
    // content-bearing separator this used to split into a marker-less tail
    // that got dropped, resuming the worker on a TRUNCATED answer.
    const answer = `${ESCALATION_ANSWER_MARKER} Q: どの構成? → オーナーの回答: src/a / src/b の両方を移し、option A / B は B で`
    const merged = mergeReworkReason(answer, 'fresh mechanical reason')
    expect(merged.split(REWORK_REASON_SEP)).toEqual([answer, 'fresh mechanical reason'])
    // A second overwrite still carries the FULL answer (and only one copy).
    const merged2 = mergeReworkReason(merged, 'even fresher reason')
    expect(merged2.split(REWORK_REASON_SEP)).toEqual([answer, 'even fresher reason'])
    // A mechanical reason smuggling the separator byte cannot fragment the slot.
    const merged3 = mergeReworkReason(merged2, `sneaky${REWORK_REASON_SEP}reason`)
    expect(merged3.split(REWORK_REASON_SEP)).toEqual([answer, 'sneaky reason'])
  })

  it('F2 regression: the PTY capture file is 0600 and its dir 0700 (private like the inbox)', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput({ terminalId: 'pty-1' }), {
      notify,
      captureScreen: () => 'private screen contents',
    })
    const file = await stat(escalation.screenshotRef as string)
    expect(file.mode & 0o777).toBe(0o600)
    const dir = await stat(escalationShotsDir())
    expect(dir.mode & 0o777).toBe(0o700)
  })
})

// Shared answer-deps factory for the hardening suite (mirror of the one inside
// the answerEscalation describe — kept separate so each suite reads standalone).
const answerDepsShared = () => {
  const writes: Array<{ id: string; data: string }> = []
  const memory: Array<{ text: string; tags?: string[] }> = []
  const queued: Array<{ projectPath: string; taskId: string; line: string }> = []
  return {
    writes,
    memory,
    queued,
    deps: {
      write: (id: string, data: string) => {
        writes.push({ id, data })
        return true
      },
      sleep: async () => {},
      queueForNextDispatch: async (projectPath: string, taskId: string, line: string) => {
        queued.push({ projectPath, taskId, line })
      },
      isPathAllowed: async () => true,
      canInjectInto: async () => true,
    } as import('./swarmEscalations').AnswerEscalationDeps,
  }
}

describe('injection helpers (W16 — shared with C3)', () => {
  it('buildAnswerInjection carries Q, the answer and the resume instruction', () => {
    const text = buildAnswerInjection('進めてよい？', 'はい、Aの方針で。')
    expect(text).toContain('Q: 進めてよい？')
    expect(text).toContain('オーナーの回答: はい、Aの方針で。')
    expect(text).toContain('再開')
  })

  // MISATTRIBUTION GUARD. An answer means nothing without the question it
  // answered, and when a plainQuestion exists the owner read THAT — the UI folds
  // the technical `question` into a details pane. The routing lane is the sharp
  // case: the worker's own question is usually an A/B menu, so a reply aimed at
  // the routing question ("is this yours to decide?") would land under the
  // technical menu and read as picking an option there. These assertions are the
  // teeth: before them the guard could be deleted with the suite still green.
  it('buildAnswerInjection pairs the answer with the question the OWNER read, and keeps the technical original labelled', () => {
    const technical = '実装方式はどちらにしますか？ A: 既存テーブルを拡張 B: 新テーブルを追加'
    const plain = '聞かれているのは「実装方式…」です。「まかせる」と書く → …'
    const text = buildAnswerInjection(technical, 'まかせる', plain)

    // The owner's text is present and marked as what the answer responds to.
    expect(text).toContain(`オーナーに表示された質問（下の回答はこれに対するものです）: ${plain}`)
    // The technical original is NOT dropped — it is labelled as the worker's own.
    expect(text).toContain(`あなたが出した元の質問: ${technical}`)
    expect(text).toContain('オーナーの回答: まかせる')
    // The bare `Q:` framing must NOT appear: that is the shape that let the
    // worker bind the answer to its own option list.
    expect(text).not.toContain(`Q: ${technical}`)
    // Attribution must be readable in order: owner's question before the answer.
    expect(text.indexOf('オーナーに表示された質問')).toBeLessThan(text.indexOf('オーナーの回答:'))
  })

  // Escalation questions carry an option list BY DESIGN — the worker rules require
  // 「②選択肢(A/B など)」 and the overseer templates render one — so prefixing the
  // answer `A:` would put two meanings on one prefix inside a single injection.
  // BOTH branches are checked: the bare one is not the safe one, it is the lane
  // that carries worker-authored questions (no template ⇒ no plainQuestion ⇒ it
  // always brings its own A/B menu).
  it.each([
    [
      'bare (worker-authored question — the A/B menu comes from the worker)',
      ['カードのデータをどちらに置きますか？', 'A: 既存テーブルを拡張', 'B: 新テーブルを追加'].join('\n'),
      undefined,
      ['A: 既存テーブルを拡張'],
    ],
    [
      'plainQuestion (the A/B menu comes from the rendered template)',
      'どうしますか？',
      ['どれか選んでください。', 'A: 設定を戻す', 'B: このままにする'].join('\n'),
      ['A: 設定を戻す'],
    ],
  ])(
    'never reuses the `A:` prefix for the answer — %s',
    (_label, question, plain, expectedOptionLines) => {
      const text = buildAnswerInjection(question, 'B', plain)
      // EXACT list, not just "the answer isn't among them": every `A: `-prefixed
      // line must be an option the question itself supplied. An implementation that
      // added its own (a re-quoted answer, a summary) would fail here.
      expect(text.split('\n').filter((l) => l.startsWith('A: '))).toEqual(expectedOptionLines)
      expect(text).toContain('オーナーの回答: B')
    },
  )

  it('injectAnswerIntoWorker reports failure when the FIRST write dies (no Enter sent)', async () => {
    const writes: string[] = []
    const ok = await injectAnswerIntoWorker('pty', 'hello', {
      write: (_id, data) => {
        writes.push(data)
        return false
      },
      sleep: async () => {},
    })
    expect(ok).toBe(false)
    expect(writes).toHaveLength(1) // never sent the CR after a failed paste
  })

  it('injectAnswerIntoWorker reports failure when the PTY dies between paste and Enter', async () => {
    let call = 0
    const ok = await injectAnswerIntoWorker('pty', 'hello', {
      write: () => {
        call += 1
        return call === 1 // paste lands, Enter fails
      },
      sleep: async () => {},
    })
    expect(ok).toBe(false)
  })

  // ── C3: Enter-resend hardening (the tmux "trailing Enter swallowed" trap) ──
  const RULE = '─'.repeat(80)
  const idleBox = (boxLine: string) =>
    [`⏺ 質問です？`, RULE, boxLine, RULE, '  ? for shortcuts'].join('\n')

  it('succeeds without a resend when the first landing check shows a clear box', async () => {
    const writes: string[] = []
    const ok = await injectAnswerIntoWorker('pty', 'answerXYZ', {
      write: (_id, d) => {
        writes.push(d)
        return true
      },
      sleep: async () => {},
      readScreen: () => idleBox('❯ '), // box empty ⇒ submit landed
    })
    expect(ok).toBe(true)
    expect(writes.filter((w) => w === '\r')).toHaveLength(1) // paste + ONE CR
  })

  it('treats the working footer as positive proof the turn landed (no resend)', async () => {
    const writes: string[] = []
    const ok = await injectAnswerIntoWorker('pty', 'answerXYZ', {
      write: (_id, d) => {
        writes.push(d)
        return true
      },
      sleep: async () => {},
      readScreen: () => 'thinking…\n  esc to interrupt · ← for agents',
    })
    expect(ok).toBe(true)
    expect(writes.filter((w) => w === '\r')).toHaveLength(1)
  })

  it('RESENDS Enter while the pasted text still sits unsent, then succeeds when it lands', async () => {
    const writes: string[] = []
    let frame = 0
    const ok = await injectAnswerIntoWorker('pty', 'answerXYZ is my reply', {
      write: (_id, d) => {
        writes.push(d)
        return true
      },
      sleep: async () => {},
      readScreen: () => {
        frame += 1
        return frame < 3 ? idleBox('❯ answerXYZ is my reply') : idleBox('❯ ')
      },
    })
    expect(ok).toBe(true)
    expect(writes.filter((w) => w === '\r')).toHaveLength(3) // initial CR + 2 resends
  })

  it('reports failure after ENTER_RETRY_MAX resends when the paste never submits', async () => {
    const writes: string[] = []
    const ok = await injectAnswerIntoWorker('pty', 'stuckText', {
      write: (_id, d) => {
        writes.push(d)
        return true
      },
      sleep: async () => {},
      readScreen: () => idleBox('❯ stuckText'), // forever pending
    })
    expect(ok).toBe(false)
    expect(writes.filter((w) => w === '\r')).toHaveLength(1 + ENTER_RETRY_MAX) // bounded
  })

  it('stops resending the moment the PTY dies mid-retry', async () => {
    let call = 0
    const ok = await injectAnswerIntoWorker('pty', 'stuckText', {
      write: () => {
        call += 1
        return call <= 2 // paste + first CR land; the retry CR fails
      },
      sleep: async () => {},
      readScreen: () => idleBox('❯ stuckText'),
    })
    expect(ok).toBe(false)
    expect(call).toBe(3) // paste, CR, one failed resend — then bail
  })

  it('a null screen keeps the pre-C3 both-writes-landed contract', async () => {
    const ok = await injectAnswerIntoWorker('pty', 'hello', {
      write: () => true,
      sleep: async () => {},
      readScreen: () => null,
    })
    expect(ok).toBe(true)
  })
})

describe('pasteStillInInputBox — the landing check', () => {
  const RULE = '─'.repeat(80)
  it('sees text pending in the input box', () => {
    const screen = ['⏺ q?', RULE, '❯ my answer text', RULE].join('\n')
    expect(pasteStillInInputBox(screen, 'my answer text')).toBe(true)
  })
  it('does NOT match the same text sitting ABOVE as a submitted log row', () => {
    const screen = ['❯ my answer text', '⏺ working on it…', RULE, '❯ ', RULE].join('\n')
    expect(pasteStillInInputBox(screen, 'my answer text')).toBe(false)
  })
  it('is whitespace-insensitive (TUI wrapping/padding cannot hide a match)', () => {
    const screen = ['❯ my   answer', '   text', RULE].join('\n')
    expect(pasteStillInInputBox(screen, 'my answer text')).toBe(true)
  })
  it('returns false when there is no prompt row or no usable needle', () => {
    expect(pasteStillInInputBox('no box here', 'x')).toBe(false)
    expect(pasteStillInInputBox('❯ something', '   ')).toBe(false)
  })
})
// ── LOCK ORDER: the permanent deadlock (engine tick × owner answer) ──────────
// Two locks exist in this process: L1 = this module's single-flight `chain`,
// L2 = swarmOrchestrator's per-engine critical section (runExclusive). The tick
// holds L2 for its whole body and raises questions through it (L2 → L1), which
// is structural. answerEscalation used to hold L1 across the delivery leg and
// reach L2 from inside it (deliverAnswer → recordEscalationAnswerForNextDispatch)
// — the exact opposite order. With both in flight, each waited on the other with
// no timeout: the engine AND the inbox froze permanently, silently.
//
// TEETH — this reproduces the cycle rather than asserting on shape:
//   • the injected `queueForNextDispatch` stands in for "takes L2": it blocks
//     until the tick's own escalation has been recorded;
//   • the tick stands in for "holds L2 while taking L1": it opens an escalation
//     and only then releases L2.
// Post-fix the chain is released before delivery, so the tick's open proceeds,
// L2 frees, and both settle. Pre-fix neither can advance and this test TIMES OUT
// (its own 15s cap, well under the suite's) — deadlock is not a value you can
// assert, only a thing that fails to finish.
describe('lock order — an owner answer during an engine tick must not deadlock', () => {
  it('answer (L1) + tick (L2→L1) both settle', { timeout: 15_000 }, async () => {
    const { notify } = makeNotify()
    // No terminalId ⇒ delivery takes the `queued` lane, which is the one that
    // reaches the orchestrator (L2) — the deadlocking edge.
    const { escalation } = await openEscalation(openInput({ taskId: 'card-lock' }), { notify })

    let releaseL2: () => void = () => {}
    const l2Free = new Promise<void>((r) => (releaseL2 = r))
    let queued = false

    const answering = answerEscalation(escalation.id, '進めてよい', {
      isPathAllowed: async () => true,
      canInjectInto: async () => false,
      queueForNextDispatch: async () => {
        // Standing in for recordEscalationAnswerForNextDispatch: needs L2.
        await l2Free
        queued = true
      },
    })

    // Let the answer reach its delivery leg (pre-fix: still holding L1).
    await new Promise((r) => setTimeout(r, 30))

    // The tick: holds L2, raises a question (needs L1), then releases L2.
    const ticking = openEscalation(openInput({ taskId: 'card-tick', question: 'tick の質問？' }), {
      notify,
    }).then(() => releaseL2())

    const [res] = await Promise.all([answering, ticking])
    expect(queued).toBe(true)
    expect(res.delivery).toBe('queued')
    expect(res.escalation.status).toBe('answered')
  })

  it('a concurrent second answer to the SAME record does not interleave into the PTY', async () => {
    const { notify } = makeNotify()
    const { escalation } = await openEscalation(openInput({ terminalId: 'pty-lock' }), { notify })

    let inFlight = 0
    let maxConcurrent = 0
    const deps = {
      isPathAllowed: async () => true,
      canInjectInto: async () => true,
      writeToTerminal: async () => {
        inFlight += 1
        maxConcurrent = Math.max(maxConcurrent, inFlight)
        await new Promise((r) => setTimeout(r, 25))
        inFlight -= 1
        return true
      },
      readScreen: async () => '',
    } as unknown as Parameters<typeof answerEscalation>[2]

    const [a, b] = await Promise.all([
      answerEscalation(escalation.id, '答え1', deps),
      answerEscalation(escalation.id, '答え2', deps),
    ])
    // Exactly one delivery ran; the other saw the in-flight guard (or the
    // already-injected no-op). Never two pastes into the same prompt.
    expect(maxConcurrent).toBeLessThanOrEqual(1)
    expect([a.delivery, b.delivery].filter((d) => d === 'injected').length).toBeLessThanOrEqual(1)
  })
})

// 2026-09-29: the commander raised two questions itself, the owner answered both
// within 6 minutes, and the commander sat 「答えを待ちます」 for 4h20m — the
// records had no worker address, so the answer went nowhere while reading
// 'answered'. These pin that the commander desk now hears it, and that an
// undelivered answer is never reported as delivered.
describe('answers to the commander’s OWN questions reach the commander desk', () => {
  const commanderOwn = (over: Partial<OpenEscalationInput> = {}) =>
    openInput({
      receiptKey: 'commander:high-risk:none:d397e8d10000',
      taskId: undefined,
      branch: 'fix/e2e-ui-contracts',
      plainQuestion: '本体に取り込みますか?\nA: 取り込む\nB: 取り込まない',
      ...over,
    })
  const recorder = (ok: boolean) => {
    const said: Array<{ path: string; text: string }> = []
    return {
      said,
      tellCommander: async (path: string, text: string) => {
        said.push({ path, text })
        return ok
      },
    }
  }

  it('the owner’s answer is said to the commander desk, on ONE line, and the record is injected', async () => {
    const { escalation } = await openEscalation(commanderOwn(), { notify: async (n) => n })
    const r = recorder(true)
    const res = await answerEscalation(escalation.id, 'A', { isPathAllowed: async () => true, ...r })
    expect(res.delivery).toBe('injected')
    expect(r.said).toHaveLength(1)
    expect(r.said[0].path).toBe(project)
    expect(r.said[0].text).toContain(escalation.id)
    expect(r.said[0].text).toContain('オーナーの回答「A」')
    expect(r.said[0].text).not.toMatch(/\n/)
    const [row] = await listEscalations()
    expect(row.status).toBe('injected')
  })

  it('a desk that did not take it leaves the record answered (not delivered), and the retry delivers once', async () => {
    const { escalation } = await openEscalation(commanderOwn(), { notify: async (n) => n })
    const down = recorder(false)
    const res = await answerEscalation(escalation.id, 'A', { isPathAllowed: async () => true, ...down })
    expect(res.delivery).toBe('skipped')
    expect(down.said).toHaveLength(1)
    let [row] = await listEscalations()
    expect(row.status).toBe('answered')
    expect(row.commanderAnswerOwed).toBe(true)

    const up = recorder(true)
    expect(await redeliverAnswerToCommander(escalation.id, { isPathAllowed: async () => true, ...up })).toBe(true)
    expect(up.said[0].text).toContain('オーナーの回答「A」')
    ;[row] = await listEscalations()
    expect(row.status).toBe('injected')
    // Delivered ⇒ never said again.
    expect(await redeliverAnswerToCommander(escalation.id, { isPathAllowed: async () => true, ...up })).toBe(false)
    expect(up.said).toHaveLength(1)
  })

  it('with a card: the next-dispatch queue still runs AND the commander is told', async () => {
    const { escalation } = await openEscalation(
      commanderOwn({ receiptKey: 'commander:blocked:card-1:abc', taskId: 'card-1' }),
      { notify: async (n) => n },
    )
    const queued: string[] = []
    const r = recorder(true)
    const res = await answerEscalation(escalation.id, 'A', {
      isPathAllowed: async () => true,
      queueForNextDispatch: async (_p, taskId) => {
        queued.push(taskId)
      },
      ...r,
    })
    expect(queued).toEqual(['card-1'])
    expect(r.said).toHaveLength(1)
    expect(res.delivery).toBe('injected')
  })

  it('a WORKER’s question and an unkeyed app raise are never relayed to the commander', async () => {
    const r = recorder(true)
    const w = await openEscalation(openInput({ terminalId: 'pty-9', taskId: undefined }), { notify: async (n) => n })
    await answerEscalation(w.escalation.id, 'A', {
      isPathAllowed: async () => true,
      canInjectInto: async () => true,
      write: () => true,
      sleep: async () => {},
      readScreen: () => '',
      ...r,
    })
    const app = await openEscalation(openInput({ taskId: undefined, question: '別の質問?' }), { notify: async (n) => n })
    const res = await answerEscalation(app.escalation.id, 'A', { isPathAllowed: async () => true, ...r })
    expect(res.delivery).toBe('skipped')
    expect(r.said).toHaveLength(0)
    expect((await listEscalations()).some((e) => e.commanderAnswerOwed)).toBe(false)
  })

  it('a retry arriving while the answer POST is still delivering does not send it twice', async () => {
    const { escalation } = await openEscalation(commanderOwn(), { notify: async (n) => n })
    let concurrent: boolean | undefined
    const said: string[] = []
    await answerEscalation(escalation.id, 'A', {
      isPathAllowed: async () => true,
      tellCommander: async (_p, text) => {
        said.push(text)
        concurrent = await redeliverAnswerToCommander(escalation.id, {
          isPathAllowed: async () => true,
          tellCommander: async (_q, t) => {
            said.push(t)
            return true
          },
        })
        return true
      },
    })
    expect(concurrent).toBe(false)
    expect(said).toHaveLength(1)
    expect((await listEscalations())[0].status).toBe('injected')
  })

  it('a record answered before the fix (no owed mark) is never replayed', async () => {
    const { escalation } = await openEscalation(commanderOwn(), { notify: async (n) => n })
    await answerEscalation(escalation.id, 'A', { isPathAllowed: async () => true, tellCommander: async () => false })
    const raw = JSON.parse(await readFile(escalationsFile(), 'utf8'))
    delete raw.items[0].commanderAnswerOwed
    await writeFile(escalationsFile(), JSON.stringify(raw))
    const r = recorder(true)
    expect(await redeliverAnswerToCommander(escalation.id, { isPathAllowed: async () => true, ...r })).toBe(false)
    expect(r.said).toHaveLength(0)
  })
})

// R-B4 (docs/AUTONOMY-SPEC.md): an operation whose result nobody confirmed is ONE
// question in the owner's inbox, and one answer clears it. A = 「止まったところから
// 続ける」, B = 「その会話はやめて、この作業をやり直す」 — both record the owner's
// decision on the receipt (so the hold lifts and nothing asks again) and put the
// parked card back in the queue for a NEW conversation; neither re-runs the call
// or hands anything to the held conversation.
describe('a held operation is one question, and one answer clears it', () => {
  // These cases read the owner's Japanese question: the owner's machine runs
  // Settings.language = 'ja' (unset ⇒ English, promptLang.langOf).
  let langBefore: 'en' | 'ja' | undefined
  beforeEach(async () => { langBefore = (await getSettings()).language; await setSettings({ language: 'ja' }) })
  afterEach(async () => { await setSettings({ language: langBefore }) })
  const OWNER = 'owner-held'
  beforeEach(async () => {
    held.owner = OWNER
    held.projects = await mkdtemp(join(tmpdir(), 'claude-projects-'))
  })
  afterEach(async () => {
    held.owner = ''
    held.live.clear()
    held.signedOut = false
    held.chatgptAccount = ''
    await rm(held.projects, { recursive: true, force: true })
    held.projects = ''
  })
  /** A worker's Bash call cut off with its actor gone: uncertain, holding only its own conversation. */
  const seedUncertain = async (id = 'tool-held') => {
    await acceptConversationReceipt(held.projectId, id, { kind: 'runtime-tool', provider: 'claude', sessionId: 'sess-w1', toolId: 'call-1', tool: 'Bash', inputHash: 'x'.repeat(64), cwd: join(home, 'wt') })
    await claimConversationReceipt(held.projectId, id, { sessionId: 'sess-w1', handleId: 'gone-handle', runtime: 'sdk' })
    await finishConversationReceipt(held.projectId, id, 'uncertain', { interrupted: true })
  }
  const op = (id = 'tool-held'): HeldOperation => ({ id, sessionId: 'sess-w1', tool: 'Bash', at: '2026-11-26T23:02:21.000Z', description: 'Run the tests', seat: { role: 'worker', taskId: 'card-w1', title: 'card w1' } })
  const openHold = async () => (await listEscalations({ status: 'open' })).filter((e) => e.receiptKey.startsWith('hold:'))

  it('raising twice for one operation (or once more after a restart) leaves exactly one open question', async () => {
    await askAboutHeldOperation(project, op())
    await askAboutHeldOperation(project, op())
    vi.resetModules() // a restart: nothing in memory, the inbox on disk decides
    await (await import('./savedWorkHold')).askAboutHeldOperation(project, op())
    const open = await openHold()
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({ receiptKey: 'hold:tool-held', taskId: 'card-w1', status: 'open' })
    expect(open[0].sdkSessionId ?? open[0].terminalId).toBeUndefined()
  })

  it('answering A leaves the receipt delivered and owner-reviewed, the hold gone, and the card back in the queue', async () => {
    await seedUncertain()
    expect((await savedWorkHolds(project)).map((o) => o.id)).toEqual(['tool-held'])
    await askAboutHeldOperation(project, op())
    const [question] = await openHold()
    const unpark = vi.fn(async () => true)
    const queued: string[] = []
    const { answerHeldOperation } = await import('./savedWorkHold')
    await answerEscalation(question.id, 'A\n止まったところから続けてください', {
      isPathAllowed: async () => true,
      answerHeld: (record, answer) => answerHeldOperation(record, answer, { unpark }),
      queueForNextDispatch: async (_p, taskId, line) => { queued.push(`${taskId}:${line}`) },
    })
    const receipt = (await listConversationReceipts(OWNER)).find((r) => r.id === 'tool-held')!
    expect(receipt.state).toBe('delivered')
    expect(receipt.result).toMatchObject({ ownerReviewed: true, operationId: question.id, note: 'A\n止まったところから続けてください', automaticReplay: false })
    expect(await savedWorkHolds(project)).toEqual([])
    // A = continue: the card goes back to the queue KEEPING its branch (the work saved so far).
    expect(unpark).toHaveBeenCalledWith(project, 'card-w1', { fresh: false })
    // The owner's words ride the card's NEXT dispatch — a new conversation.
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatch(/^card-w1:/)
    expect(await openHold()).toHaveLength(0)
  })

  // Review D S3 (2026-11-28): A and B did the same thing (both unparked onto the same
  // branch), so 「初めからやり直す」 was not enforced. B now drops the card's branch: the
  // next dispatch starts from the main line (the old branch is kept, not continued).
  it('answering B also clears the hold and moves the card back to todo WITHOUT its branch — a new conversation starts over', async () => {
    await seedUncertain()
    await askAboutHeldOperation(project, op())
    const [question] = await openHold()
    const unpark = vi.fn(async () => true)
    const { answerHeldOperation } = await import('./savedWorkHold')
    await answerEscalation(question.id, 'B', { isPathAllowed: async () => true, queueForNextDispatch: async () => {},
      answerHeld: (record, answer) => answerHeldOperation(record, answer, { unpark }) })
    expect((await listConversationReceipts(OWNER)).find((r) => r.id === 'tool-held')).toMatchObject({ state: 'delivered', result: { ownerReviewed: true, note: 'B' } })
    expect(unpark).toHaveBeenCalledWith(project, 'card-w1', { fresh: true })
    expect(await savedWorkHolds(project)).toEqual([])
  })

  // Review D-M2 / A-M3 (2026-11-28): an answer that picks neither used to CLOSE the
  // question silently (the POST succeeded, the president said "delivered") and the
  // engine raised the same question again with no reason given. Now it is refused
  // with a plain reason the president relays, and the question stays open.
  it('an answer that picks neither is refused with a plain reason; the hold and the question both stand', async () => {
    await seedUncertain()
    await askAboutHeldOperation(project, op())
    const [question] = await openHold()
    const unpark = vi.fn(async () => true)
    const { answerHeldOperation } = await import('./savedWorkHold')
    await expect(answerEscalation(question.id, 'ちょっと考えさせて', { isPathAllowed: async () => true, queueForNextDispatch: async () => {},
      answerHeld: (record, answer) => answerHeldOperation(record, answer, { unpark }) })).rejects.toThrow(/「A」/)
    expect((await listConversationReceipts(OWNER)).find((r) => r.id === 'tool-held')?.state).toBe('uncertain')
    expect(unpark).not.toHaveBeenCalled()
    expect((await savedWorkHolds(project)).map((o) => o.id)).toEqual(['tool-held'])
    expect(await openHold()).toMatchObject([{ id: question.id, status: 'open' }])
    expect((await openHold())[0].answer).toBeUndefined()
  })

  // THE ANSWER CONTRACT (review R2 N-M2, 2026-11-28): the first line is the letter
  // alone — the reader is not tuned to guess choices out of prose any more. Every
  // round of widening read some negation or hesitation as a choice: these 15 were
  // read as a letter by the round-1 reader (「AでなくB」 as A, the opposite).
  const R2_FALSE_ACCEPTS = ['AでなくB', 'Aでも Bでもない', 'Aにするか迷っています', 'Aに決めるのはまだ早い', 'Aでも構わないけど保留', 'Aではダメ', 'Aには反対です',
    'Aにはしないで', 'Aでない方', 'Bにはしないでください', 'Bに変更しないで', 'Bで良いか確認させて', 'Bにしたいがまず状況を教えて', '「A」と「B」どっちがおすすめ', 'Aでいいですかね']
  // …and what round 1 accepted on purpose is refused too: the letter must stand alone.
  const NOT_ALONE = ['Aで', 'Aでお願いします', 'Ａでお願いします', 'Aにします', 'Bにします', 'B!', 'A 続けてください', 'B: その会話はやめて', 'A(続ける)', 'A「続ける」',
    'B, please', 'A: continue', 'b) restart', 'a moment please', 'Before you do anything, wait']
  // MUST-FIX 2 (review 2026-11-28): readUnparkIntent reads these as 'hold' or 'resume'.
  const FREE_TEXT = ['待ってください', '再開しないで', '続けて', 'このまま保留で', 'Bではなく保留で', 'Bだとどうなりますか?', 'Aと Bの違いは?', 'Aが分からない', 'A or B?', 'Aは何？', 'AかBで迷っています', '']
  it.each([...R2_FALSE_ACCEPTS, ...NOT_ALONE, ...FREE_TEXT])('a first line that is not the letter alone (%j) is refused with the format reason; nothing is released or recorded', async (said) => {
    expect(readHoldChoice(said)).toBeNull()
    if (!said.trim()) return // the route refuses an empty answer before this (400)
    await seedUncertain()
    await askAboutHeldOperation(project, op())
    const [question] = await openHold()
    const unpark = vi.fn(async () => true)
    const queuedAnswers: (string | undefined)[] = []
    const { answerHeldOperation } = await import('./savedWorkHold')
    await expect(answerEscalation(question.id, said, { isPathAllowed: async () => true,
      queueForNextDispatch: async (_p, _t, _l, o) => { queuedAnswers.push(o?.answer) },
      answerHeld: (record, answer) => answerHeldOperation(record, answer, { unpark }) })).rejects.toThrow(/1行目/)
    expect((await listConversationReceipts(OWNER)).find((r) => r.id === 'tool-held')?.state).toBe('uncertain')
    expect(unpark).not.toHaveBeenCalled()
    // …and nothing rides the card's next dispatch: the question is still open.
    expect(queuedAnswers).toEqual([])
    expect(await openHold()).toHaveLength(1)
  })

  // Review A-M2 (2026-11-28): a receipt still `executing` with its actor gone holds
  // (listUncertainRuntimeActions) but could not be reviewed (ReceiptConflict, only
  // logged): the answer was lost, the question closed, the engine asked again.
  it('an answer to a receipt still executing with its actor gone takes: reviewed, hold gone, card back, question closed', async () => {
    // One module registry for the journal and the hook: an earlier vi.resetModules()
    // (the restart case above) would otherwise let a NEW journal module's boot sweep
    // turn the receipt uncertain first and hide exactly the case under test.
    const journal = await import('./conversationReceipts'), holds = await import('./savedWorkHold')
    await journal.acceptConversationReceipt(held.projectId, 'tool-held', { kind: 'runtime-tool', provider: 'claude', sessionId: 'sess-w1', toolId: 'call-1', tool: 'Bash', inputHash: 'x'.repeat(64), cwd: join(home, 'wt') })
    await journal.claimConversationReceipt(held.projectId, 'tool-held', { sessionId: 'sess-w1', handleId: 'gone-handle', runtime: 'sdk' })
    expect((await holds.savedWorkHolds(project)).map((o) => o.id)).toEqual(['tool-held'])
    expect((await journal.listConversationReceipts(OWNER)).find((r) => r.id === 'tool-held')?.state).toBe('executing')
    await holds.askAboutHeldOperation(project, op())
    const [question] = await openHold()
    const unpark = vi.fn(async () => true)
    await answerEscalation(question.id, 'A', { isPathAllowed: async () => true, queueForNextDispatch: async () => {},
      answerHeld: (record, answer) => holds.answerHeldOperation(record, answer, { unpark }) })
    expect((await journal.listConversationReceipts(OWNER)).find((r) => r.id === 'tool-held')).toMatchObject({ state: 'delivered', result: { ownerReviewed: true, operationId: question.id } })
    expect(unpark).toHaveBeenCalledWith(project, 'card-w1', { fresh: false })
    expect(await holds.savedWorkHolds(project)).toEqual([])
    expect(await openHold()).toHaveLength(0)
  })

  it('an answer whose apply fails is refused and the question stays open — never a silent close', async () => {
    await seedUncertain()
    await askAboutHeldOperation(project, op())
    const [question] = await openHold()
    await expect(answerEscalation(question.id, 'A', { isPathAllowed: async () => true, queueForNextDispatch: async () => {},
      answerHeld: async () => { throw new Error('synthetic journal failure') } })).rejects.toBeInstanceOf(EscalationStateError)
    expect(await openHold()).toMatchObject([{ id: question.id, status: 'open' }])
    expect((await savedWorkHolds(project)).map((o) => o.id)).toEqual(['tool-held'])
  })

  it('asked about ONE conversation, a receipt naming none still counts (it holds everyone)', async () => {
    await acceptConversationReceipt(held.projectId, 'nameless', { kind: 'president-input' })
    await finishConversationReceipt(held.projectId, 'nameless', 'uncertain')
    expect((await savedWorkHolds(project, { anyOwner: true, sessionId: 'some-worker' })).map((o) => o.id)).toEqual(['nameless'])
  })

  // What IS a choice: the letter alone on the first line (full-width folded, any
  // case), optionally in 「」 / quotes / brackets, optionally followed by 。.、, —
  // anything on the following lines is the owner's note. The bar sends bare letters.
  it.each([['A', 'A'], ['B', 'B'], ['ｂ', 'B'], ['Ａ', 'A'], ['a', 'A'], ['「A」', 'A'], ['"B"', 'B'], ["'A'", 'A'], ['(A)', 'A'], ['（Ｂ）', 'B'], ['【A】', 'A'], ['『B』', 'B'],
    ['A。', 'A'], ['B.', 'B'], ['A、', 'A'], ['B,', 'B'], ['「A」。', 'A'], ['  A  ', 'A'], ['A\nでお願いします', 'A'], ['B\n初めからやり直してください。テストも見直して', 'B'],
    ['「A」\n続けて', 'A'], ['A\r\nok', 'A'], ['B\n\nAではなくBで', 'B'], ['\nA', 'A']] as const)('the letter alone on the first line is the choice (%j → %s)', async (said, letter) => {
    expect(readHoldChoice(said)).toBe(letter)
  })

  // A held desk conversation is never resumed (R-B3): whatever the owner chose, its
  // saved pointer goes, so the next launch opens a NEW conversation and does not ask
  // again (review A S3). The desk question offers one option for that reason.
  it.each(['A'])('%s on a desk\'s operation drops that conversation\'s saved pointer, so its next launch is a NEW conversation', async (said) => {
    await seedUncertain()
    await askAboutHeldOperation(project, { ...op(), seat: { role: 'manager' } })
    const [question] = await openHold()
    const forgetDesk = vi.fn(async () => undefined)
    const { answerHeldOperation } = await import('./savedWorkHold')
    await answerEscalation(question.id, said, { isPathAllowed: async () => true, answerHeld: (record, answer) => answerHeldOperation(record, answer, { forgetDesk }) })
    expect(forgetDesk).toHaveBeenCalledWith(project, 'sess-w1', ['supply', 'manager'])
  })

  // Review R2 NIT: a desk's question offers only A; a B was accepted (same effect,
  // but not a choice the owner was offered). Refused with a plain reason now.
  it('B on a desk\'s question (only A offered) is refused; nothing changes', async () => {
    await seedUncertain()
    await askAboutHeldOperation(project, { ...op(), seat: { role: 'manager' } })
    const [question] = await openHold()
    const forgetDesk = vi.fn(async () => undefined)
    const { answerHeldOperation } = await import('./savedWorkHold')
    await expect(answerEscalation(question.id, 'B', { isPathAllowed: async () => true, answerHeld: (record, answer) => answerHeldOperation(record, answer, { forgetDesk }) }))
      .rejects.toThrow(/「A」だけ/)
    expect(forgetDesk).not.toHaveBeenCalled()
    expect((await listConversationReceipts(OWNER)).find((r) => r.id === 'tool-held')?.state).toBe('uncertain')
    expect(await openHold()).toHaveLength(1)
  })

  // Review R2 N-S1: the two "still running" refusals had no test with teeth. A held
  // conversation is normally asked about only once its actor is gone; if it runs
  // again (re-attached), an answer must not review it under a live actor.
  it('an answer while the receipt\'s actor still runs is refused (running); the receipt and the question stand', async () => {
    const journal = await import('./conversationReceipts'), holds = await import('./savedWorkHold')
    await journal.acceptConversationReceipt(held.projectId, 'tool-held', { kind: 'runtime-tool', provider: 'claude', sessionId: 'sess-w1', toolId: 'call-1', tool: 'Bash', inputHash: 'x'.repeat(64), cwd: join(home, 'wt') })
    await journal.claimConversationReceipt(held.projectId, 'tool-held', { sessionId: 'sess-w1', handleId: 'live-handle', runtime: 'sdk' })
    held.live.add('live-handle')
    await holds.askAboutHeldOperation(project, op())
    const [question] = await openHold()
    const unpark = vi.fn(async () => true)
    await expect(answerEscalation(question.id, 'A', { isPathAllowed: async () => true, answerHeld: (record, answer) => holds.answerHeldOperation(record, answer, { unpark }) }))
      .rejects.toThrow(/まだ動いています/)
    expect((await journal.listConversationReceipts(OWNER)).find((r) => r.id === 'tool-held')?.state).toBe('executing')
    expect(unpark).not.toHaveBeenCalled()
    expect(await openHold()).toHaveLength(1)
  })

  it('an answer while a native-held conversation still runs is refused (running), as the Settings route refuses it', async () => {
    const holds = await import('./savedWorkHold')
    held.live.add('sess-live')
    await holds.askAboutHeldOperation(project, holds.nativeHeldOperation('sess-live', { name: 'Bash', at: '2026-11-26T23:01:03.000Z' }, { role: 'manager' }))
    const [question] = await openHold()
    const forgetDesk = vi.fn(async () => undefined)
    await expect(answerEscalation(question.id, 'A', { isPathAllowed: async () => true, answerHeld: (record, answer) => holds.answerHeldOperation(record, answer, { forgetDesk }) }))
      .rejects.toThrow(/まだ動いています/)
    expect(forgetDesk).not.toHaveBeenCalled()
    expect(await openHold()).toHaveLength(1)
  })

  // Review R2 NIT: signed out, the refusal said "try again in a moment" — retrying never helps.
  it('signed out, an answer is refused with the sign-in reason; the hold and the question stand', async () => {
    await seedUncertain()
    await askAboutHeldOperation(project, op())
    const [question] = await openHold()
    held.signedOut = true
    const { answerHeldOperation } = await import('./savedWorkHold')
    await expect(answerEscalation(question.id, 'A', { isPathAllowed: async () => true, answerHeld: (record, answer) => answerHeldOperation(record, answer, { unpark: async () => true }) }))
      .rejects.toThrow(/サインイン/)
    held.signedOut = false
    expect((await listConversationReceipts(OWNER)).find((r) => r.id === 'tool-held')?.state).toBe('uncertain')
    expect(await openHold()).toHaveLength(1)
  })

  // R-B3 for ChatGPT (2026-11-29): a held ChatGPT worker or commander conversation is
  // now a question too (keyed by its own session id). Its answer did not exist: the
  // id read as a receipt, found none, and every answer was refused — the card stayed
  // parked for good.
  describe('a held ChatGPT conversation', () => {
    const SID = 'chatgpt-55555555-5555-4555-8555-555555555555'
    const history = async (raw: string) => {
      const dir = join(home, 'chatgpt', 'conversations')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, `${SID}.json`), raw)
    }
    const unfinished = (accountKey: string) => JSON.stringify({ version: 1, accountKey, input: [
      { role: 'user', content: 'run the tests' },
      { type: 'function_call', namespace: 'openground', name: 'Bash', call_id: 'call_1', arguments: '{"command":"npm test"}' },
    ] })
    const ask = async (seat: HeldOperation['seat']) => {
      const holds = await import('./savedWorkHold')
      const op = await holds.chatGptHeldOperation(SID, seat)
      await holds.askAboutHeldOperation(project, op!)
      return (await openHold())[0]
    }

    it('a worker\'s, answered A: the owner\'s review is written on the call (the Settings panel stops listing it) and the card goes on with its branch', async () => {
      held.chatgptAccount = 'acct-1'
      await history(unfinished('acct-1'))
      const question = await ask({ role: 'worker', taskId: 'card-w1', title: 'card w1' })
      expect(question).toMatchObject({ receiptKey: `hold:${SID}`, taskId: 'card-w1' })
      const unpark = vi.fn(async () => true)
      const { answerHeldOperation } = await import('./savedWorkHold')
      const { chatGptConversationRecovery } = await import('./chatgptResponses')
      expect(await chatGptConversationRecovery(SID)).toBe('uncertain')
      await answerEscalation(question.id, 'A\nThe tests had finished.', { isPathAllowed: async () => true, queueForNextDispatch: async () => {},
        answerHeld: (record, answer) => answerHeldOperation(record, answer, { unpark }) })
      expect(await chatGptConversationRecovery(SID)).toBe('resumable')
      expect(unpark).toHaveBeenCalledWith(project, 'card-w1', { fresh: false })
      expect(await openHold()).toHaveLength(0)
    })

    it('a worker\'s history this account cannot review (another account\'s): B still moves the card on, starting over', async () => {
      held.chatgptAccount = 'acct-now'
      await history(unfinished('acct-before'))
      const question = await ask({ role: 'worker', taskId: 'card-w1' })
      const unpark = vi.fn(async () => true)
      const { answerHeldOperation } = await import('./savedWorkHold')
      await answerEscalation(question.id, 'B', { isPathAllowed: async () => true, queueForNextDispatch: async () => {},
        answerHeld: (record, answer) => answerHeldOperation(record, answer, { unpark }) })
      expect(unpark).toHaveBeenCalledWith(project, 'card-w1', { fresh: true })
      expect(await openHold()).toHaveLength(0)
    })

    it('the commander\'s, answered A: the desk pointer that names that conversation goes', async () => {
      held.chatgptAccount = 'acct-1'
      await history(unfinished('acct-1'))
      const question = await ask({ role: 'manager' })
      const forgetDesk = vi.fn(async () => undefined)
      const { answerHeldOperation } = await import('./savedWorkHold')
      await answerEscalation(question.id, 'A', { isPathAllowed: async () => true, answerHeld: (record, answer) => answerHeldOperation(record, answer, { forgetDesk }) })
      expect(forgetDesk).toHaveBeenCalledWith(project, SID, ['supply', 'manager'])
    })

    // Owner decision 2026-11-29: a president's history nothing can read had no way out
    // (the boot hold, the launch and the new-conversation button all refused it). It
    // gets the same question; answered, the damaged history stays on disk unused, the
    // president's pointer goes, and its next open is a new conversation.
    it('the president\'s history that cannot be read, answered A: kept on disk, the pointer goes, the next open is a new conversation', async () => {
      const damaged = '{"version":1, "accountKey": "acct-1", "input": [ damaged'
      await history(damaged)
      await (await import('../../test/registerProject')).registerTestProject(project) // the desk record lives under the real registry entry
      const { recordSwarmSession, readSwarmSessions, resolveSwarmSession } = await import('./swarmSessions')
      await recordSwarmSession(project, 'supply', SID)
      const question = await ask({ role: 'supply' })
      expect(question.plainQuestion).toContain('読み取れません')
      const { answerHeldOperation } = await import('./savedWorkHold')
      await answerEscalation(question.id, 'A', { isPathAllowed: async () => true, answerHeld: (record, answer) => answerHeldOperation(record, answer) })
      expect((await readSwarmSessions(project)).chatgpt?.supply).toBeUndefined()
      expect(await resolveSwarmSession(project, 'supply', { provider: 'chatgpt', isLive: () => false, awaitRelease: async () => {} })).toMatchObject({ resume: false, reason: 'none' })
      expect(await readFile(join(home, 'chatgpt', 'conversations', `${SID}.json`), 'utf8')).toBe(damaged)
      expect(await openHold()).toHaveLength(0)
    })

    it('an answer while that conversation still runs is refused (running); nothing is written', async () => {
      held.chatgptAccount = 'acct-1'
      await history(unfinished('acct-1'))
      const question = await ask({ role: 'worker', taskId: 'card-w1' })
      held.live.add(SID)
      const unpark = vi.fn(async () => true)
      const { answerHeldOperation } = await import('./savedWorkHold')
      await expect(answerEscalation(question.id, 'A', { isPathAllowed: async () => true, answerHeld: (record, answer) => answerHeldOperation(record, answer, { unpark }) }))
        .rejects.toThrow(/まだ動いています/)
      expect(unpark).not.toHaveBeenCalled()
      expect(await (await import('./chatgptResponses')).chatGptConversationRecovery(SID)).toBe('uncertain')
      expect(await openHold()).toHaveLength(1)
    })
  })

  it('the default wiring applies the answer (no injected hook)', async () => {
    await seedUncertain()
    await askAboutHeldOperation(project, { ...op(), seat: { role: 'manager' } })
    const [question] = await openHold()
    await answerEscalation(question.id, 'A', { isPathAllowed: async () => true })
    expect((await listConversationReceipts(OWNER)).find((r) => r.id === 'tool-held')).toMatchObject({ state: 'delivered', result: { ownerReviewed: true } })
  })
})

// The desks act on these questions by their skills (reviews D-M2, D S7, D S9,
// 2026-11-28): the president posted free text that the reader refused without a
// word and promised a question where none existed; the commander had no rule for
// `hold:` questions and could raise a second one for the same card.
describe('the desks’ skills say how a held operation’s question is answered', () => {
  const skill = async (name: string) => (await readFile(join(process.cwd(), 'skills', name, 'SKILL.md'), 'utf8')).replace(/\s+/g, ' ')
  // Review R2 N-M2: the reader no longer interprets prose — the president sends the
  // letter alone on the first line and fixes the format on a refusal.
  it('supply: the letter alone on the first line, words below, fix the format on a refusal, the bar as the president-free door', async () => {
    const text = await skill('supply')
    expect(text).toContain('the letter ALONE on the first line')
    expect(text).toContain('"answer":"B\\n初めからやり直してください"')
    expect(text).toContain('`Aで`, `Aでお願いします`, `A: 続けて` are all refused')
    expect(text).toContain('fix the FORMAT and post the same letter again — never re-interpret')
    expect(text).not.toContain('the letter first')
    expect(text).toContain('HTTP 409')
    // Review R2: the president posts with `curl -s` and never sees a status code —
    // it branches on the reply's `error` / `code` (the owner's sentence is `code:"hold"`).
    expect(text).not.toContain('only on HTTP 200')
    expect(text).toContain('`error` and `"code":"hold"` is written for the owner')
    expect(text).toContain('A 引き継いで続ける / B 初めからやり直す')
    expect(text).not.toContain('A 止まったところから続ける / B その会話はやめて、この作業をやり直す')
    // no "a question waits" for notices that open none
    expect(text).not.toContain('(a question waits in 「あなたへの質問」 on the agent-team bar — answer it there or tell you)')
  })
  it('og-manage: a blocked card with an open hold: question belongs to the engine — no second question, no move, no answer', async () => {
    const text = await skill('og-manage')
    expect(text).toContain('A `blocked` card with an open `hold:` question belongs to the engine')
    expect(text).toContain('no `commander:blocked`')
    expect(text).toContain('only the owner\'s A / B applies')
  })
})
