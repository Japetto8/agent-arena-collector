// Where each agent session runs on THIS machine: its tmux pane, terminal app, tty and folder.
//
// Kept only in ~/.agent-arena/whereabouts.json (mode 600) and never sent anywhere: the arena
// server sees session ids, names and verdicts, nothing about your windows or paths. The
// optional focus helper (focus.mjs) reads it to bring an agent's terminal to the front.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { CONFIG_DIR } from './send.mjs'

const FILE = () => join(process.env.ARENA_HOME || CONFIG_DIR, 'whereabouts.json')
const KEEP_MS = 3 * 24 * 3_600_000
const MAX = 300

export function readWhereabouts() {
  try { return JSON.parse(readFileSync(FILE(), 'utf8')) } catch { return {} }
}

/** What the environment says about the terminal this process runs in. Cheap: env first. */
export function describeTerminal(env = process.env, ppid = process.ppid) {
  const w = {}
  if (env.TMUX && env.TMUX_PANE) {
    w.tmuxPane = env.TMUX_PANE // e.g. %3
    w.tmuxSocket = env.TMUX.split(',')[0] // the server socket, for `tmux -S`
  }
  if (env.TERM_PROGRAM) w.app = env.TERM_PROGRAM // iTerm.app, Apple_Terminal, vscode, WezTerm, ...
  // Inside tmux, TERM_PROGRAM says "tmux"; macOS still passes the outer app's bundle id.
  if (env.__CFBundleIdentifier) w.bundle = env.__CFBundleIdentifier
  if (env.ITERM_SESSION_ID) w.iterm = env.ITERM_SESSION_ID.split(':').pop() // its session's unique id
  if (env.WEZTERM_PANE) w.wezterm = env.WEZTERM_PANE
  if (env.KITTY_WINDOW_ID) w.kitty = env.KITTY_WINDOW_ID
  // The agent's controlling terminal, e.g. ttys004: how Terminal.app names its tabs.
  if (ppid && process.platform !== 'win32') {
    try {
      const tty = execFileSync('ps', ['-o', 'tty=', '-p', String(ppid)], { encoding: 'utf8', timeout: 500 }).trim()
      if (tty && tty !== '?' && tty !== '??') w.tty = tty.startsWith('/dev/') ? tty : `/dev/${tty}`
    } catch {}
  }
  return w
}

/**
 * Remember where a session runs. Called by the hook; only writes when something changed, so
 * a busy agent does not rewrite the file on every tool call.
 */
export function rememberSession(id, info, now = Date.now()) {
  if (!id) return
  const all = readWhereabouts()
  const prev = all[id]
  const next = { ...info, seen: now }
  if (prev && JSON.stringify({ ...prev, seen: 0 }) === JSON.stringify({ ...next, seen: 0 }) && now - prev.seen < 3_600_000) return
  all[id] = next
  const ids = Object.keys(all)
    .filter((k) => now - (all[k].seen ?? 0) < KEEP_MS)
    .sort((a, b) => all[b].seen - all[a].seen)
    .slice(0, MAX)
  const kept = Object.fromEntries(ids.map((k) => [k, all[k]]))
  try {
    mkdirSync(join(FILE(), '..'), { recursive: true })
    const tmp = `${FILE()}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 })
    renameSync(tmp, FILE())
  } catch {}
}
