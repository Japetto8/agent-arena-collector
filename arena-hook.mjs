#!/usr/bin/env node
// The one hook script every harness runs.
//
//   Claude Code:  node arena-hook.mjs claude-code        (payload on stdin)
//   Codex hooks:  node arena-hook.mjs codex-hooks        (payload on stdin)
//   Codex notify: node arena-hook.mjs codex '<json>'     (payload as the last argument)
//   Cursor:       node arena-hook.mjs cursor             (payload on stdin)
//
// Contract with the harness: exit 0, print nothing, never take long. Whatever goes wrong
// here — no server, bad JSON, a full disk — the agent must not notice.

import { readFileSync, statSync, appendFileSync } from 'node:fs'
import { dirname, join, basename, resolve, isAbsolute } from 'node:path'
import { NORMALIZERS } from './normalize.mjs'
import { loadConfig, send, redactName } from './send.mjs'
import { rememberSession, describeTerminal } from './whereabouts.mjs'

const STDIN_TIMEOUT_MS = 1000

async function readStdin() {
  if (process.stdin.isTTY) return ''
  return new Promise((ok) => {
    let data = ''
    const timer = setTimeout(() => ok(data), STDIN_TIMEOUT_MS)
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (c) => { data += c })
    process.stdin.on('end', () => { clearTimeout(timer); ok(data) })
    process.stdin.on('error', () => { clearTimeout(timer); ok(data) })
  })
}

/**
 * Repo name and branch for a working directory, read straight from .git — no `git`
 * subprocess, which would cost more than the rest of the hook put together. A worktree is
 * reported under its main repo's name, so all of a repo's worktrees share one plot.
 */
export function gitInfo(cwd) {
  let dir = cwd
  for (let i = 0; i < 40 && dir; i++) {
    const dotgit = join(dir, '.git')
    try {
      const st = statSync(dotgit)
      let gitDir = dotgit
      let repoRoot = dir
      if (st.isFile()) {
        // Worktree or submodule: ".git" is a file pointing at the real git dir.
        const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, 'utf8'))
        if (m) {
          gitDir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(dir, m[1].trim())
          const wt = gitDir.split(/[\\/]\.git[\\/]worktrees[\\/]/)
          if (wt.length === 2) repoRoot = wt[0]
        }
      }
      let branch = ''
      try {
        const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
        const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head)
        branch = ref ? ref[1] : head.slice(0, 7)
      } catch {}
      return { repo: basename(repoRoot), branch }
    } catch {}
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return { repo: cwd ? basename(cwd) : '', branch: '' }
}

export async function main(argv = process.argv.slice(2)) {
  const harness = argv[0]
  const normalize = NORMALIZERS[harness]
  if (!normalize) return
  const config = loadConfig()
  if (!config.enabled) return

  const raw = harness === 'codex' ? argv[argv.length - 1] : await readStdin()
  let payload
  try { payload = JSON.parse(raw) } catch { return }

  const cwd = payload.cwd || (Array.isArray(payload.workspace_roots) ? payload.workspace_roots[0] : '') || process.cwd()
  const git = gitInfo(cwd)
  const events = normalize(payload, {
    now: Date.now(),
    user: config.user,
    team: config.team,
    repo: redactName(git.repo, config.privacy),
    branch: config.privacy === 'hashed' ? '' : git.branch,
    localHour: new Date().getHours(),
  })
  if (process.env.ARENA_DEBUG_LOG) {
    // What would be sent, never the raw payload: safe to paste into a bug report.
    try { appendFileSync(process.env.ARENA_DEBUG_LOG, events.map((e) => JSON.stringify({ hook: payload.hook_event_name, ...e })).join('\n') + '\n') } catch {}
  }
  // Note, on this machine only, which terminal the session runs in, so the optional focus
  // helper can bring it forward. Only when a session starts or gets a prompt: cheap enough.
  const first = events[0]
  if (first && config.whereabouts !== false && events.some((e) => e.type === 'session.start' || e.type === 'prompt')) {
    rememberSession(`${first.harness}:${first.session}`, { ...describeTerminal(), cwd, harness: first.harness })
  }
  if (events.length) await send(events, config)
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('arena-hook.mjs')) {
  main().catch(() => {}).finally(() => process.exit(0))
}
