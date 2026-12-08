#!/usr/bin/env node
// Optional: bring an agent's terminal to the front when you click its hero in the arena.
//
//   node focus.mjs                 # run the helper (leave it running; Ctrl+C to stop)
//   node focus.mjs --list          # the sessions it knows, and where they run
//   node focus.mjs <session-id>    # focus one now, e.g. claude-code:3f2a…
//
// The arena page asks http://127.0.0.1:4748/focus with a session id; this looks the session
// up in ~/.agent-arena/whereabouts.json (written by the hook, never sent anywhere) and asks
// your terminal to show it. It listens on loopback only, answers only pages from your own
// arena's address, and can do exactly one thing: focus a terminal it already knows.
//
// Supported: tmux (any OS), iTerm2 and Terminal.app (macOS), WezTerm, kitty (with remote
// control on), and VS Code (brings the window for the folder forward). tmux is tested; the
// others follow each app's documented scripting interface but have not been run here.

import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { loadConfig } from './send.mjs'
import { readWhereabouts } from './whereabouts.mjs'

const VERSION = 1

function run(cmd, args, timeout = 3000) {
  return new Promise((ok) => {
    execFile(cmd, args, { timeout }, (err) => ok(!err))
  })
}

// AppleScript takes the id as an argument (`on run argv`), never pasted into the script.
const ITERM = `on run argv
  set wanted to item 1 of argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if unique id of s is wanted then
            select w
            tell t to select
            tell s to select
            activate
            return "ok"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "not found"
end run`

const TERMINAL_APP = `on run argv
  set wanted to item 1 of argv
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if tty of t is wanted then
          set selected of t to true
          set index of w to 1
          activate
          return "ok"
        end if
      end repeat
    end repeat
  end tell
  error "not found"
end run`

const MAC_APPS = { 'iTerm.app': 'iTerm', Apple_Terminal: 'Terminal', vscode: 'Visual Studio Code', WezTerm: 'WezTerm', ghostty: 'Ghostty' }

/** The ways to show a session, best first. Each is [label, command, args]. Pure, so tested. */
export function plansFor(w, platform = process.platform) {
  const plans = []
  if (w.tmuxPane) {
    const S = w.tmuxSocket ? ['-S', w.tmuxSocket] : []
    plans.push(['tmux', 'tmux', [...S, 'select-window', '-t', w.tmuxPane]])
    plans.push(['tmux', 'tmux', [...S, 'select-pane', '-t', w.tmuxPane]])
    plans.push(['tmux', 'tmux', [...S, 'switch-client', '-t', w.tmuxPane]]) // fine to fail: no client attached
  }
  if (platform === 'darwin' && w.app === 'iTerm.app' && w.iterm) plans.push(['iTerm2', 'osascript', ['-e', ITERM, w.iterm]])
  else if (platform === 'darwin' && w.app === 'Apple_Terminal' && w.tty) plans.push(['Terminal', 'osascript', ['-e', TERMINAL_APP, w.tty]])
  else if (w.wezterm) plans.push(['WezTerm', 'wezterm', ['cli', 'activate-pane', '--pane-id', String(w.wezterm)]])
  else if (w.kitty) plans.push(['kitty', 'kitty', ['@', 'focus-window', '--match', `id:${w.kitty}`]])
  else if (w.harness === 'cursor' && w.cwd) plans.push(['Cursor', 'cursor', [w.cwd]]) // its CLI brings the folder's window forward
  else if (w.app === 'vscode' && w.cwd) plans.push(['VS Code', 'code', [w.cwd]])
  // tmux inside a terminal app on macOS: also bring that app forward.
  if (platform === 'darwin' && w.tmuxPane) {
    if (w.bundle) plans.push(['app', 'open', ['-b', w.bundle]])
    else if (MAC_APPS[w.app]) plans.push(['app', 'open', ['-a', MAC_APPS[w.app]]])
  }
  return plans
}

/** Focus a session by its arena id. Resolves { ok, how } or { ok: false, error }. */
export async function focus(id, where = readWhereabouts()) {
  const w = where[id]
  if (!w) return { ok: false, error: 'unknown session: it has not sent a prompt since the helper was installed' }
  const plans = plansFor(w)
  if (!plans.length) return { ok: false, error: `no way to focus a ${w.app || 'plain'} terminal yet` }
  const done = []
  for (const [label, cmd, args] of plans) if (await run(cmd, args)) done.push(label)
  return done.length ? { ok: true, how: [...new Set(done)].join(' + ') } : { ok: false, error: 'the terminal did not respond' }
}

/** Origins allowed to ask: your arena (from config) and a local one. */
export function allowedOrigins(config, extra = process.env.ARENA_FOCUS_ORIGINS || '') {
  const out = new Set(['http://127.0.0.1:4747', 'http://localhost:4747'])
  try { out.add(new URL(config.url).origin) } catch {}
  for (const o of extra.split(',').map((x) => x.trim()).filter(Boolean)) out.add(o.replace(/\/+$/, ''))
  return out
}

export function createFocusServer({ config = loadConfig(), focusImpl = focus } = {}) {
  const origins = allowedOrigins(config)
  return createServer((req, res) => {
    const origin = req.headers.origin
    const host = String(req.headers.host ?? '').toLowerCase()
    const port = req.socket.localPort
    // Loopback names only (stops DNS rebinding), and only pages from your arena.
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) { res.writeHead(421).end(); return }
    if (origin && !origins.has(origin)) { res.writeHead(403).end(); return }
    if (origin) {
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('vary', 'origin')
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET, POST',
        'access-control-allow-headers': 'content-type',
        // Chrome asks before a public page talks to a local address.
        'access-control-allow-private-network': 'true',
        'access-control-max-age': '600',
      })
      res.end()
      return
    }
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.method === 'GET' && req.url === '/ping') return reply(200, { ok: true, version: VERSION })
    if (req.method === 'POST' && req.url === '/focus') {
      let body = ''
      req.on('data', (c) => { body += c; if (body.length > 2000) req.destroy() })
      req.on('end', async () => {
        let id = ''
        try { id = String(JSON.parse(body).session ?? '') } catch {}
        if (!/^[\w.-]{1,40}:[\w.@-]{1,128}$/.test(id)) return reply(400, { ok: false, error: 'bad session id' })
        reply(200, await focusImpl(id))
      })
      return
    }
    reply(404, { ok: false, error: 'not found' })
  })
}

async function main() {
  const arg = process.argv[2]
  if (arg === '--list') {
    for (const [id, w] of Object.entries(readWhereabouts())) {
      const how = plansFor(w).map((p) => p[0])
      console.log(`${id}\n    ${w.app || 'terminal'}${w.tmuxPane ? ` · tmux ${w.tmuxPane}` : ''} · ${w.cwd ?? ''} · ${how.length ? [...new Set(how)].join(' + ') : 'cannot focus'}`)
    }
    return
  }
  if (arg) {
    console.log(await focus(arg))
    return
  }
  const config = loadConfig()
  const server = createFocusServer({ config })
  server.listen(config.focusPort, '127.0.0.1', () => {
    console.log(`[focus] listening on http://127.0.0.1:${config.focusPort} for ${[...allowedOrigins(config)].join(', ')}`)
  })
}

if (process.argv[1]?.endsWith('focus.mjs')) main()
