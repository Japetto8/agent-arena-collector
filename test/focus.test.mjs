import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { plansFor, createFocusServer, allowedOrigins } from '../focus.mjs'

const HOOK = resolve(import.meta.dirname, '../arena-hook.mjs')
const hasTmux = (() => { try { execFileSync('tmux', ['-V']); return true } catch { return false } })()

test('plans: tmux first, then the terminal app; nothing for an unknown terminal', () => {
  const p = plansFor({ tmuxPane: '%3', tmuxSocket: '/tmp/s', app: 'iTerm.app', iterm: 'ABC' }, 'darwin')
  assert.deepEqual(p.map((x) => x[0]), ['tmux', 'tmux', 'tmux', 'iTerm2', 'app'])
  assert.deepEqual(p[0][2], ['-S', '/tmp/s', 'select-window', '-t', '%3'])
  // The id travels as an argument, never inside the script text.
  assert.equal(p[3][2].at(-1), 'ABC')
  assert.ok(!p[3][2][1].includes('ABC'))
  assert.deepEqual(plansFor({ app: 'Apple_Terminal', tty: '/dev/ttys004' }, 'darwin')[0][0], 'Terminal')
  assert.deepEqual(plansFor({ app: 'Apple_Terminal', tty: '/dev/ttys004' }, 'linux'), [])
  assert.deepEqual(plansFor({ app: 'vscode', cwd: '/w/shop' }, 'linux')[0], ['VS Code', 'code', ['/w/shop']])
  assert.deepEqual(plansFor({}, 'linux'), [])
  // tmux inside iTerm on a Mac: tmux reports itself, the bundle id still names the app.
  assert.deepEqual(plansFor({ tmuxPane: '%1', app: 'tmux', bundle: 'com.googlecode.iterm2' }, 'darwin').at(-1), ['app', 'open', ['-b', 'com.googlecode.iterm2']])
})

test('real tmux: the hook notes its pane, and focus brings that pane back', { skip: !hasTmux && 'tmux not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arena-focus-'))
  const sock = join(dir, 'tmux.sock')
  const tm = (...a) => execFileSync('tmux', ['-S', sock, ...a], { encoding: 'utf8' }).trim()
  try {
    tm('new-session', '-d', '-s', 'arena', '-x', '120', '-y', '30')
    tm('new-window', '-t', 'arena')
    tm('select-window', '-t', 'arena:0')
    // Run the real hook inside window 0, as Claude Code would.
    const payload = join(dir, 'p.json')
    writeFileSync(payload, JSON.stringify({ session_id: 'tm-1', cwd: dir, hook_event_name: 'UserPromptSubmit', prompt: 'x' }))
    const env = `ARENA_HOME=${dir} ARENA_URL=http://127.0.0.1:1 ARENA_USER=ada`
    tm('send-keys', '-t', 'arena:0', `${env} ${JSON.stringify(process.execPath)} ${JSON.stringify(HOOK)} claude-code < ${JSON.stringify(payload)}`, 'Enter')
    const file = join(dir, 'whereabouts.json')
    for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 50))
    const where = JSON.parse(readFileSync(file, 'utf8'))
    const w = where['claude-code:tm-1']
    assert.ok(w?.tmuxPane, JSON.stringify(where))
    assert.equal(w.tmuxPane, tm('display-message', '-p', '-t', 'arena:0', '#{pane_id}'))

    tm('select-window', '-t', 'arena:1')
    assert.equal(tm('display-message', '-p', '-t', 'arena', '#{window_index}'), '1')
    const { focus } = await import('../focus.mjs')
    const r = await focus('claude-code:tm-1', where)
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(tm('display-message', '-p', '-t', 'arena', '#{window_index}'), '0')
  } finally {
    try { tm('kill-server') } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the helper answers only your arena, only on loopback names', async () => {
  const config = { url: 'https://arena.example.com', focusPort: 0 }
  const calls = []
  const server = createFocusServer({ config, focusImpl: async (id) => { calls.push(id); return { ok: true, how: 'test' } } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  const req = (path, opts = {}) => fetch(base + path, opts)
  try {
    assert.ok(allowedOrigins(config).has('https://arena.example.com'))
    const pre = await req('/focus', { method: 'OPTIONS', headers: { origin: 'https://arena.example.com' } })
    assert.equal(pre.status, 204)
    assert.equal(pre.headers.get('access-control-allow-private-network'), 'true')
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://arena.example.com')
    assert.equal((await req('/ping', { headers: { origin: 'https://evil.example' } })).status, 403)
    const ok = await req('/focus', { method: 'POST', headers: { origin: 'https://arena.example.com', 'content-type': 'application/json' }, body: JSON.stringify({ session: 'claude-code:abc-123' }) })
    assert.deepEqual(await ok.json(), { ok: true, how: 'test' })
    const bad = await req('/focus', { method: 'POST', body: JSON.stringify({ session: 'x; rm -rf /' }) })
    assert.equal(bad.status, 400)
    assert.deepEqual(calls, ['claude-code:abc-123'])
  } finally {
    server.close()
  }
})
