#!/usr/bin/env node
// Live Codex activity from its own session files, for richer heroes than `notify` gives.
//
//   node codex-watch.mjs        # leave running; Ctrl+C to stop
//
// Codex writes every session to ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl.
// This tails the recently-modified ones and turns their records into arena events. Read-only:
// nothing here writes to Codex's files.
//
// Use this OR the `notify` hook, not both: both report finished turns, so running both counts
// every Codex turn twice.
//
// The record format is Codex's private one and changes between versions. The mapping was
// checked against Codex's source (codex-rs/history rollout_payload.rs and rollout policy.rs,
// December 2026): every line is {timestamp, type, payload}. What we read:
//   session_meta                      payload.id, payload.cwd, payload.git.branch
//   event_msg task_started/turn_started, task_complete/turn_complete (payload.error), turn_aborted
//   response_item function_call / custom_tool_call / *_output      ("legacy" history mode)
//   event_msg item_completed, item.type CommandExecution / FileChange  ("paginated" mode)
//   event_msg patch_apply_end         (legacy mode only)
// exec_command_end is NOT saved in rollout files (Codex treats it as transient), so shell
// results come from the *_output records or from item_completed. A call can show up in both;
// it is counted once by call id. Anything unrecognised is ignored.

import { readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import { classifyCommand, inferOk } from './classify.mjs'
import { loadConfig, send, redactName } from './send.mjs'
import { gitInfo } from './arena-hook.mjs'

const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex')
const SESSIONS = join(CODEX_HOME, 'sessions')
const POLL_MS = 1500
const RECENT_MS = 6 * 60 * 60_000

/**
 * Map one parsed rollout record to events. `state` is per file: it remembers the session id,
 * cwd and which call ids were which kind of tool, because a tool's result only names its call.
 */
export function mapRecord(r, state, ctx) {
  if (!r || typeof r !== 'object') return []
  const p = r.payload ?? {}
  const base = () => ({
    ts: ctx.now,
    user: ctx.user,
    team: ctx.team,
    harness: 'codex',
    session: state.session,
    repo: state.repo,
    branch: state.branch,
    data: { localHour: ctx.localHour },
  })
  const ev = (type, data = {}) => {
    const b = base()
    return { ...b, type, data: { ...b.data, ...data } }
  }

  if (r.type === 'session_meta') {
    state.session = p.id || state.session
    if (p.cwd) {
      const g = ctx.gitInfo(p.cwd)
      state.repo = ctx.redact(g.repo)
      state.branch = ctx.privacy === 'hashed' ? '' : (p.git?.branch || g.branch)
    }
    return state.session ? [ev('session.start')] : []
  }
  if (!state.session) return []

  if (r.type === 'event_msg') {
    switch (p.type) {
      case 'task_started':
      case 'turn_started': return [ev('prompt')]
      case 'task_complete':
      case 'turn_complete': return p.error ? [ev('error', { reason: 'agent' }), ev('turn.end')] : [ev('turn.end')]
      case 'turn_aborted': return [ev('turn.end')]
      case 'exec_command_end': { // not persisted by current Codex; kept for older files
        if (!endCall(state, p.call_id)) return []
        const cat = state.calls.get(p.call_id) || classifyCommand(cmdString(p.command))
        state.calls.delete(p.call_id)
        return [ev('tool.end', { tool: 'shell', category: cat, ok: inferOk({ exitCode: p.exit_code }) ?? true })]
      }
      case 'patch_apply_end':
        if (!endCall(state, p.call_id)) return []
        state.calls.delete(p.call_id)
        return [ev('tool.end', { tool: 'apply_patch', category: 'edit', ok: p.success !== false })]
      case 'item_completed': {
        const it = p.item ?? {}
        if (it.type === 'CommandExecution') {
          if (it.source === 'user_shell') return [] // the person typed it, not the agent
          if (it.status === 'declined' || it.status === 'in_progress') return []
          if (!endCall(state, it.id)) return []
          const cat = state.calls.get(it.id) || classifyCommand(cmdString(it.command))
          state.calls.delete(it.id)
          const ok = it.status === 'failed' ? false : (inferOk({ exitCode: it.exit_code }) ?? true)
          return [ev('tool.end', { tool: 'shell', category: cat, ok })]
        }
        if (it.type === 'FileChange') {
          if (it.status === 'declined') return []
          if (!endCall(state, it.id)) return []
          state.calls.delete(it.id)
          return [ev('tool.end', { tool: 'apply_patch', category: 'edit', ok: it.status !== 'failed' })]
        }
        return []
      }
      default: return []
    }
  }

  if (r.type === 'response_item') {
    if (p.type === 'function_call' || p.type === 'local_shell_call' || p.type === 'custom_tool_call') {
      const name = p.name || p.type
      let category = 'tool'
      if (name === 'apply_patch') category = 'edit'
      else if (['shell', 'exec_command', 'local_shell_call', 'container.exec'].includes(name)) {
        let args = p.arguments
        if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = {} } }
        category = classifyCommand(cmdString(args?.command ?? args?.cmd ?? p.action?.command))
      } else if (name.startsWith('mcp__') || p.server) category = 'mcp'
      if (p.call_id) state.calls.set(p.call_id, category)
      return [ev('tool.start', { tool: name, category })]
    }
    if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output' || p.type === 'local_shell_call_output') {
      // The same call may also arrive as item_completed; count whichever comes first.
      if (!endCall(state, p.call_id)) return []
      const category = state.calls.get(p.call_id) || 'tool'
      state.calls.delete(p.call_id)
      let exitCode
      let text = ''
      const out = p.output
      if (typeof out === 'string') {
        text = out
        try { exitCode = JSON.parse(out)?.metadata?.exit_code } catch {}
        const m = /Exit code:\s*(\d+)/.exec(out)
        if (exitCode == null && m) exitCode = Number(m[1])
      } else if (out && typeof out === 'object') {
        exitCode = out.metadata?.exit_code
        text = String(out.output ?? '')
      }
      const ok = inferOk({ exitCode, output: ['test', 'build', 'lint'].includes(category) ? text : '' }) ?? true
      return [ev('tool.end', { tool: 'shell', category, ok })]
    }
  }
  return []
}

/** True the first time a call id ends; false for the second report of the same call. */
function endCall(state, id) {
  if (!id) return true
  if (state.ended.has(id)) return false
  state.ended.add(id)
  if (state.ended.size > 2000) state.ended.delete(state.ended.values().next().value)
  return true
}

function cmdString(c) {
  if (Array.isArray(c)) {
    // ["bash", "-lc", "npm test"] → "npm test"
    if (c.length >= 3 && /sh$/.test(c[0]) && c[1].startsWith('-')) return String(c[2])
    return c.join(' ')
  }
  return typeof c === 'string' ? c : ''
}

/** The first line of a file. session_meta can be large (it carries the base instructions). */
function firstLine(file, size) {
  const fd = openSync(file, 'r')
  try {
    let text = ''
    const chunk = Buffer.alloc(65536)
    for (let pos = 0; pos < Math.min(size, 4 << 20); pos += chunk.length) {
      const n = readSync(fd, chunk, 0, chunk.length, pos)
      if (!n) break
      text += chunk.toString('utf8', 0, n)
      const i = text.indexOf('\n')
      if (i >= 0) return text.slice(0, i)
    }
    return text
  } finally {
    closeSync(fd)
  }
}

function recentRollouts(now) {
  const out = []
  const walk = (dir, depth) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory() && depth < 3) walk(full, depth + 1)
      else if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) {
        try {
          const st = statSync(full)
          if (now - st.mtimeMs < RECENT_MS) out.push({ file: full, size: st.size })
        } catch {}
      }
    }
  }
  walk(SESSIONS, 0)
  return out
}

async function main() {
  const config = loadConfig()
  const files = new Map() // path → { offset, state, partial }
  let first = true
  console.log(`[codex-watch] watching ${SESSIONS} → ${config.url}`)
  for (;;) {
    const now = Date.now()
    const batch = []
    for (const { file, size } of recentRollouts(now)) {
      let f = files.get(file)
      if (!f) {
        // On start, skip history: only what happens from now on is news.
        f = { offset: first ? size : 0, partial: '', state: { session: '', repo: '', branch: '', calls: new Map(), ended: new Set() } }
        files.set(file, f)
        if (first) {
          // Still learn which session and repo the file belongs to.
          const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(basename(file))
          if (m) f.state.session = m[1]
          f.needsMeta = true
        }
      }
      if (f.needsMeta) {
        f.needsMeta = false
        try {
          const r = JSON.parse(firstLine(file, size))
          if (r.type === 'session_meta') mapRecord(r, f.state, ctx(config, now))
        } catch {}
      }
      if (size <= f.offset) continue
      const fd = openSync(file, 'r')
      const buf = Buffer.alloc(size - f.offset)
      readSync(fd, buf, 0, buf.length, f.offset)
      closeSync(fd)
      f.offset = size
      const text = f.partial + buf.toString('utf8')
      const lines = text.split('\n')
      f.partial = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        let r
        try { r = JSON.parse(line) } catch { continue }
        batch.push(...mapRecord(r, f.state, ctx(config, now)))
      }
    }
    first = false
    if (batch.length) await send(batch, config)
    await new Promise((r) => setTimeout(r, POLL_MS))
  }
}

function ctx(config, now) {
  return {
    now,
    user: config.user,
    team: config.team,
    privacy: config.privacy,
    localHour: new Date(now).getHours(),
    gitInfo,
    redact: (n) => redactName(n, config.privacy),
  }
}

if (process.argv[1]?.endsWith('codex-watch.mjs')) main()
