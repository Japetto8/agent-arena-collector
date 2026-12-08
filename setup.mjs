#!/usr/bin/env node
// Connect your agents to an arena.
//
//   node setup.mjs status
//   node setup.mjs config --url http://127.0.0.1:4747 --user ada [--team platform] [--token T] [--privacy hashed]
//   node setup.mjs claude              # how to install the Claude Code plugin
//   node setup.mjs codex  [--write]    # add lifecycle hooks to ~/.codex/hooks.json
//   node setup.mjs codex-notify [--write]  # older Codex: the notify hook in config.toml
//   node setup.mjs cursor [--write]    # add hooks to ~/.cursor/hooks.json
//   node setup.mjs nudge <url> [--after 120]   # hear on your phone when an agent waits on you
//   node setup.mjs nudge [--test|--off]        # show, test or turn off your nudge
//
// Without --write, the codex and cursor commands only print what they would change. With it,
// the original file is copied to <file>.bak-agent-arena first.

import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { CONFIG_DIR, loadConfig } from './send.mjs'

const HOOK = resolve(import.meta.dirname, 'arena-hook.mjs')
const NODE = process.execPath
const [cmd = 'status', ...rest] = process.argv.slice(2)
const flags = {}
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) {
    const k = rest[i].slice(2)
    flags[k] = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true
  }
}

function backup(file) {
  if (existsSync(file)) copyFileSync(file, `${file}.bak-agent-arena`)
}

/** Codex: one `notify` program per config. If one is already set, we do not replace it. */
export function codexNotifyEdit(toml, node = NODE, hook = HOOK) {
  const line = `notify = [${JSON.stringify(node)}, ${JSON.stringify(hook)}, "codex"]`
  if (/^\s*notify\s*=/m.test(toml)) {
    if (toml.includes(hook)) return { status: 'present', toml }
    return { status: 'conflict', toml, line }
  }
  // Top-level keys must come before the first [table].
  const firstTable = toml.search(/^\s*\[/m)
  const next = firstTable === -1
    ? `${toml.replace(/\s*$/, '')}${toml.trim() ? '\n' : ''}${line}\n`
    : `${toml.slice(0, firstTable)}${line}\n\n${toml.slice(firstTable)}`
  return { status: 'added', toml: next, line }
}

const CODEX_EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'SubagentStart', 'SubagentStop']

/**
 * Codex lifecycle hooks: the same layout as Claude Code's hooks.json. Every entry is async,
 * except SessionEnd (see below), so Codex never waits on the arena. PermissionRequest is listed so the hero can raise its
 * hand; an async hook cannot answer the request, so it changes nothing about approvals.
 */
export function codexHooksEdit(json, node = NODE, hook = HOOK) {
  const cfg = json && typeof json === 'object' ? structuredClone(json) : {}
  cfg.hooks ??= {}
  const command = `${JSON.stringify(node)} ${JSON.stringify(hook)} codex-hooks`
  let added = 0
  for (const e of CODEX_EVENTS) {
    cfg.hooks[e] ??= []
    const ours = cfg.hooks[e].some((g) => (g.hooks ?? []).some((h) => String(h.command ?? '').includes('arena-hook.mjs')))
    if (!ours) {
      // Codex runs SessionEnd synchronously whatever we ask (and warns if asked otherwise);
      // the hook is quick and has its own short timeout, so that is fine.
      cfg.hooks[e].push({ hooks: [{ type: 'command', command, ...(e === 'SessionEnd' ? {} : { async: true }), timeout: 10 }] })
      added++
    }
  }
  return { added, json: cfg }
}

const CURSOR_EVENTS = ['sessionStart', 'sessionEnd', 'afterFileEdit', 'afterShellExecution', 'afterMCPExecution', 'stop']

/** Cursor: merge our command into each event's list, leaving the user's own hooks alone. */
export function cursorHooksEdit(json, node = NODE, hook = HOOK) {
  const cfg = json && typeof json === 'object' ? structuredClone(json) : {}
  cfg.version ??= 1
  cfg.hooks ??= {}
  const command = `${JSON.stringify(node)} ${JSON.stringify(hook)} cursor`
  let added = 0
  for (const e of CURSOR_EVENTS) {
    cfg.hooks[e] ??= []
    if (!cfg.hooks[e].some((h) => String(h.command ?? '').includes('arena-hook.mjs'))) {
      cfg.hooks[e].push({ command })
      added++
    }
  }
  return { added, json: cfg }
}

/** Which harnesses are hooked up on this machine. Pure on `home`, so tested. */
export function localHarnesses(home = homedir(), hook = HOOK, env = process.env) {
  const read = (f) => { try { return readFileSync(f, 'utf8') } catch { return '' } }
  const codexHome = env.CODEX_HOME || join(home, '.codex')
  const claude = (() => {
    try {
      const plugins = JSON.parse(read(join(home, '.claude', 'settings.json')) || '{}').enabledPlugins ?? {}
      return Object.entries(plugins).some(([k, on]) => k.startsWith('agent-arena@') && on) ? 'plugin enabled' : ''
    } catch { return '' }
  })()
  const codex = read(join(codexHome, 'hooks.json')).includes(hook) ? 'hooks.json' : read(join(codexHome, 'config.toml')).includes(hook) ? 'notify' : ''
  const cursor = read(join(home, '.cursor', 'hooks.json')).includes(hook) ? 'hooks.json' : ''
  return { 'claude-code': claude, codex, cursor }
}

const SETUP_HINT = { 'claude-code': 'node setup.mjs claude', codex: 'node setup.mjs codex --write', cursor: 'node setup.mjs cursor --write' }
const LABEL = { 'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Cursor' }

function ago(ms) {
  const m = Math.round(ms / 60_000)
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 48 * 60 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`
}

async function main() {
  switch (cmd) {
    case 'config': {
      mkdirSync(CONFIG_DIR, { recursive: true })
      const file = join(CONFIG_DIR, 'config.json')
      let cur = {}
      try { cur = JSON.parse(readFileSync(file, 'utf8')) } catch {}
      for (const k of ['url', 'user', 'team', 'token', 'privacy']) if (typeof flags[k] === 'string') cur[k] = flags[k]
      writeFileSync(file, JSON.stringify(cur, null, 2) + '\n', { mode: 0o600 })
      console.log(`Wrote ${file}`)
      console.log({ ...cur, token: cur.token ? '••••' : undefined })
      break
    }
    case 'status': {
      const c = loadConfig()
      console.log(`Arena:   ${c.url}`)
      console.log(`You:     ${c.user}${c.team ? ` (team ${c.team})` : ''}`)
      console.log(`Privacy: ${c.privacy}${c.enabled ? '' : '  — DISABLED (ARENA_ENABLED=0)'}`)
      let me = null
      try {
        const res = await fetch(`${c.url}/api/health`, { signal: AbortSignal.timeout(2000) })
        const h = await res.json()
        console.log(`Server:  reachable${h.events != null ? ` — ${h.events} events stored` : ''}`)
        const r = await fetch(`${c.url}/api/me?user=${encodeURIComponent(c.user)}`, { headers: c.token ? { authorization: `Bearer ${c.token}` } : {}, signal: AbortSignal.timeout(2000) })
        if (r.status === 401) console.log('Token:   REFUSED by the arena. Ask its admin for a fresh invite.')
        else if (r.ok) me = await r.json()
      } catch {
        console.log('Server:  NOT reachable. Start it with `npm start` in the agent-arena folder, or check the url.')
      }
      if (me?.ownToken && me.user !== c.user) console.log(`         (the arena knows your token as ${me.user})`)
      console.log('')
      const local = localHarnesses()
      for (const h of Object.keys(LABEL)) {
        const seen = me?.harnesses?.[h]
        const here = local[h] ? `set up (${local[h]})` : h === 'claude-code' ? 'plugin not found in ~/.claude/settings.json' : 'not set up'
        const there = seen ? `last heard ${ago(me.now - seen.lastSeenAt)} · ${seen.name}, level ${seen.level}` : me ? 'nothing received yet' : ''
        console.log(`${LABEL[h].padEnd(12)} ${here}${there ? ` · ${there}` : ''}`)
        if (!local[h] && !seen) console.log(`${''.padEnd(12)} → ${SETUP_HINT[h]}`)
      }
      break
    }
    case 'claude': {
      console.log(`In Claude Code, run:

  /plugin marketplace add Japetto8/agent-arena-collector
  /plugin install agent-arena@agent-arena

Or, to try it without installing, start Claude Code with:

  claude --plugin-dir ${resolve(import.meta.dirname)}
`)
      break
    }
    case 'codex': {
      const home = process.env.CODEX_HOME || join(homedir(), '.codex')
      const file = join(home, 'hooks.json')
      let cur = {}
      if (existsSync(file)) {
        try { cur = JSON.parse(readFileSync(file, 'utf8')) } catch {
          console.log(`${file} is not valid JSON; fix it first.`)
          process.exitCode = 1
          break
        }
      }
      const r = codexHooksEdit(cur)
      const toml = existsSync(join(home, 'config.toml')) ? readFileSync(join(home, 'config.toml'), 'utf8') : ''
      const notifyToo = toml.includes('arena-hook.mjs')
      if (!r.added) { console.log(`Already set up in ${file}.`) } else if (!flags.write) {
        console.log(`Would write ${file}:\n\n${JSON.stringify(r.json, null, 2)}\n\nRun again with --write to apply.`)
      } else {
        mkdirSync(home, { recursive: true })
        backup(file)
        writeFileSync(file, JSON.stringify(r.json, null, 2) + '\n')
        console.log(`Added ${r.added} hooks to ${file}.\nRestart Codex. It will ask you to review and trust the new hooks once (/hooks).`)
      }
      if (notifyToo) console.log(`\nNote: ${join(home, 'config.toml')} also runs arena-hook.mjs as notify. Remove that line, or every Codex turn counts twice.`)
      break
    }
    case 'codex-notify': {
      const file = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml')
      const toml = existsSync(file) ? readFileSync(file, 'utf8') : ''
      const r = codexNotifyEdit(toml)
      if (r.status === 'present') { console.log(`Already set up in ${file}.`); break }
      if (r.status === 'conflict') {
        console.log(`${file} already has a notify program, and Codex allows only one.\nEither replace it with:\n\n  ${r.line}\n\nor run the watcher instead (it needs no config): node ${resolve(import.meta.dirname, 'codex-watch.mjs')}`)
        process.exitCode = 1
        break
      }
      if (!flags.write) { console.log(`Would add to ${file}:\n\n  ${r.line}\n\nRun again with --write to apply.`); break }
      mkdirSync(join(file, '..'), { recursive: true })
      backup(file)
      writeFileSync(file, r.toml)
      console.log(`Added the notify hook to ${file}. Restart Codex to pick it up.`)
      break
    }
    case 'cursor': {
      const file = join(homedir(), '.cursor', 'hooks.json')
      let cur = {}
      if (existsSync(file)) {
        try { cur = JSON.parse(readFileSync(file, 'utf8')) } catch {
          console.log(`${file} is not valid JSON; fix it first.`)
          process.exitCode = 1
          break
        }
      }
      const r = cursorHooksEdit(cur)
      if (!r.added) { console.log(`Already set up in ${file}.`); break }
      if (!flags.write) { console.log(`Would write ${file}:\n\n${JSON.stringify(r.json, null, 2)}\n\nRun again with --write to apply.`); break }
      mkdirSync(join(file, '..'), { recursive: true })
      backup(file)
      writeFileSync(file, JSON.stringify(r.json, null, 2) + '\n')
      console.log(`Added ${r.added} hooks to ${file}. Restart Cursor to pick them up.`)
      break
    }
    case 'nudge': {
      // Stored on the arena server against your token (or, on a solo arena, your name).
      const c = loadConfig()
      const url = rest.find((a) => !a.startsWith('--') && a !== flags.after)
      const [method, body] = flags.off ? ['DELETE'] : flags.test ? ['POST', { test: true }] : url ? ['POST', { url, afterSeconds: Number(flags.after) || 120 }] : ['GET']
      try {
        // With a token, the arena knows who you are; on a solo arena, your configured name.
        const res = await fetch(`${c.url}/api/me/nudge?user=${encodeURIComponent(c.user)}`, {
          method,
          headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(8000),
        })
        const r = await res.json().catch(() => ({}))
        if (!res.ok) {
          console.log(`The arena said: ${r.error || res.status}`)
          if (res.status === 401 && !c.token) console.log('A shared arena needs your own token for nudges; a solo one (on 127.0.0.1) does not.')
          process.exitCode = 1
          break
        }
        if (flags.test) console.log('Sent a test nudge. Did it arrive?')
        else if (r.nudge) console.log(`Nudges for ${r.user} go to ${r.nudge.url} after an agent has waited ${r.nudge.afterSeconds}s.`)
        else console.log(`No nudges set for ${r.user}. For your phone, install the ntfy app, subscribe to a hard-to-guess topic, then:\n  node setup.mjs nudge https://ntfy.sh/<that-topic>`)
      } catch {
        console.log(`Could not reach ${c.url}.`)
        process.exitCode = 1
      }
      break
    }
    default:
      console.log('Usage: node setup.mjs [status|config|claude|codex|codex-notify|cursor|nudge] — see the top of this file.')
      process.exitCode = 1
  }
}

if (process.argv[1]?.endsWith('setup.mjs')) main()
