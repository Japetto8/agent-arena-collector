import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, basename } from 'node:path'
import { gitInfo } from '../arena-hook.mjs'
import { createServer } from 'node:http'
import { checkEvent } from '../protocol.mjs'

const HOOK = resolve(import.meta.dirname, '../arena-hook.mjs')

// A stand-in arena: records what it receives and keeps just enough score to check the hooks.
function fakeArena() {
  const events = []
  const heroes = new Map()
  const hero = (id) => heroes.get(id) ?? heroes.set(id, { counters: { commits: 0, turns: 0, testsPassed: 0 } }).get(id)
  const sessions = new Map()
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const list = [].concat(JSON.parse(body)).flatMap((x) => x.events ?? [x])
      for (const e of list) {
        assert.deepEqual(checkEvent(e), [], `protocol: ${e.type}`)
        events.push(e)
        const h = hero(`${e.user}@${e.harness}`)
        sessions.set(`${e.harness}:${e.session}`, { repo: e.repo })
        if (e.type === 'tool.end' && e.data.category === 'commit' && e.data.ok) h.counters.commits++
        if (e.type === 'tool.end' && e.data.category === 'test' && e.data.ok) h.counters.testsPassed++
        if (e.type === 'turn.end') h.counters.turns++
      }
      res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted: list.length, errors: [] }))
    })
  })
  return { server, events, world: { heroes, sessions }, close: () => server.close() }
}

function runHook(args, stdin, env) {
  return new Promise((ok) => {
    const t0 = Date.now()
    const p = spawn(process.execPath, ['--no-warnings', HOOK, ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (c) => { out += c })
    p.on('close', (code) => ok({ code, out, ms: Date.now() - t0 }))
    if (stdin != null) p.stdin.end(stdin)
    else p.stdin.end()
  })
}

test('hook → server, end to end, silent and exit 0; queues while the server is down', async () => {
  const home = mkdtempSync(join(tmpdir(), 'arena-home-'))
  const arena = fakeArena()
  await new Promise((r) => arena.server.listen(0, '127.0.0.1', r))
  const port = arena.server.address().port
  const env = { ARENA_HOME: home, ARENA_URL: `http://127.0.0.1:${port}`, ARENA_USER: 'ada' }
  try {
    const payload = (name, extra = {}) => JSON.stringify({ session_id: 'e2e', cwd: process.cwd(), hook_event_name: name, ...extra })
    let r = await runHook(['claude-code'], payload('UserPromptSubmit', { prompt: 'hi' }), env)
    assert.equal(r.code, 0)
    assert.equal(r.out, '', 'an observer hook must print nothing')
    r = await runHook(['claude-code'], payload('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, tool_response: { stdout: '', stderr: '' } }), env)
    assert.equal(r.code, 0)
    let hero = arena.world.heroes.get('ada@claude-code')
    assert.equal(hero.counters.commits, 1)
    assert.equal(arena.world.sessions.get('claude-code:e2e').repo, gitInfo(process.cwd()).repo || basename(process.cwd()))

    // Server down: the hook still exits 0 quickly, and the event waits in the queue.
    const deadEnv = { ...env, ARENA_URL: 'http://127.0.0.1:1' }
    r = await runHook(['claude-code'], payload('Stop'), deadEnv)
    assert.equal(r.code, 0)
    assert.ok(r.ms < 4000, `took ${r.ms}ms`)
    assert.ok(existsSync(join(home, 'queue.jsonl')))
    assert.match(readFileSync(join(home, 'queue.jsonl'), 'utf8'), /turn\.end/)

    // Back up: the next hook delivers the queue too.
    r = await runHook(['claude-code'], payload('SessionEnd', { reason: 'other' }), env)
    assert.equal(r.code, 0)
    assert.ok(!existsSync(join(home, 'queue.jsonl')))
    hero = arena.world.heroes.get('ada@claude-code')
    assert.equal(hero.counters.turns, 1, 'the queued Stop arrived')

    // Codex passes its payload as an argument.
    r = await runHook(['codex', JSON.stringify({ type: 'agent-turn-complete', 'thread-id': 'cx', cwd: process.cwd() })], null, env)
    assert.equal(r.code, 0)
    assert.equal(arena.world.heroes.get('ada@codex').counters.turns, 1)

    // Codex lifecycle hooks read stdin like Claude Code's.
    const cx = (name, extra = {}) => JSON.stringify({ session_id: 'th-9', turn_id: 't1', cwd: process.cwd(), model: 'm', transcript_path: null, hook_event_name: name, ...extra })
    await runHook(['codex-hooks'], cx('UserPromptSubmit', { prompt: 'hi' }), env)
    r = await runHook(['codex-hooks'], cx('PostToolUse', { tool_name: 'Bash', tool_use_id: 'c1', tool_input: { command: 'npm test' }, tool_response: '# pass 3\n# fail 0' }), env)
    assert.equal(r.code, 0)
    assert.equal(r.out, '')
    await runHook(['codex-hooks'], cx('Stop', { stop_hook_active: false }), env)
    const cxHero = arena.world.heroes.get('ada@codex')
    assert.equal(cxHero.counters.testsPassed, 1)
    assert.equal(cxHero.counters.turns, 2)

    // Garbage in, nothing out, still exit 0.
    r = await runHook(['claude-code'], 'not json', env)
    assert.equal(r.code, 0)
    r = await runHook(['unknown-harness'], '{}', env)
    assert.equal(r.code, 0)

    // Disabled: no-op.
    r = await runHook(['claude-code'], payload('UserPromptSubmit'), { ...env, ARENA_ENABLED: '0', ARENA_USER: 'zed' })
    assert.equal(arena.world.heroes.has('zed@claude-code'), false)
  } finally {
    arena.close()
    rmSync(home, { recursive: true, force: true })
  }
})
