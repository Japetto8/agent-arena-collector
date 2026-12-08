// Delivery from a hook to the arena server.
//
// A hook runs inside somebody's agent session, so it must be fast, silent and impossible to
// break: every failure is swallowed, the request has a hard timeout, and events that could
// not be delivered go to a small queue file and ride along with the next successful send.

import { readFileSync, appendFileSync, writeFileSync, mkdirSync, existsSync, statSync, renameSync, rmSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export const CONFIG_DIR = process.env.ARENA_HOME || join(homedir(), '.agent-arena')
const QUEUE_FILE = join(CONFIG_DIR, 'queue.jsonl')
const QUEUE_MAX_BYTES = 512 * 1024
const TIMEOUT_MS = 1500

/**
 * Settings, from ~/.agent-arena/config.json with environment overrides:
 *   url      ARENA_URL     arena server, default http://127.0.0.1:4747
 *   token    ARENA_TOKEN   bearer token, if the server wants one
 *   user     ARENA_USER    your name in the arena, default your OS username
 *   team     ARENA_TEAM    optional team
 *   privacy  ARENA_PRIVACY 'names' (default) sends repo/branch names; 'hashed' sends a short
 *                          hash instead, for client work whose names should not leave the machine
 *   enabled  ARENA_ENABLED '0' turns every hook into a no-op without uninstalling anything
 *   whereabouts ARENA_WHEREABOUTS '0' stops noting which terminal each session runs in (kept
 *            on this machine only, for the focus helper)
 *   focusPort ARENA_FOCUS_PORT  port of the optional focus helper, default 4748
 */
export function loadConfig() {
  let file = {}
  try {
    file = JSON.parse(readFileSync(join(CONFIG_DIR, 'config.json'), 'utf8'))
  } catch {}
  const env = process.env
  let osUser = 'anonymous'
  try { osUser = userInfo().username } catch {}
  return {
    url: (env.ARENA_URL || file.url || 'http://127.0.0.1:4747').replace(/\/+$/, ''),
    token: env.ARENA_TOKEN || file.token || '',
    user: env.ARENA_USER || file.user || osUser,
    team: env.ARENA_TEAM || file.team || '',
    privacy: env.ARENA_PRIVACY || file.privacy || 'names',
    enabled: (env.ARENA_ENABLED ?? String(file.enabled ?? '1')) !== '0',
    whereabouts: (env.ARENA_WHEREABOUTS ?? String(file.whereabouts ?? '1')) !== '0',
    focusPort: Number(env.ARENA_FOCUS_PORT || file.focusPort || 4748),
  }
}

export function redactName(name, privacy) {
  if (!name || privacy !== 'hashed') return name
  return 'repo-' + createHash('sha256').update(name).digest('hex').slice(0, 8)
}

function readQueue() {
  try {
    if (!existsSync(QUEUE_FILE)) return []
    return readFileSync(QUEUE_FILE, 'utf8').split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
  } catch {
    return []
  }
}

function enqueue(events) {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true })
    if (existsSync(QUEUE_FILE) && statSync(QUEUE_FILE).size > QUEUE_MAX_BYTES) {
      // The arena has been away a long time: drop the oldest half rather than grow forever.
      const keep = readQueue()
      writeFileSync(QUEUE_FILE, keep.slice(Math.floor(keep.length / 2)).map((e) => JSON.stringify(e)).join('\n') + '\n')
    }
    appendFileSync(QUEUE_FILE, events.map((e) => JSON.stringify(e)).join('\n') + '\n')
  } catch {}
}

/** Take the queue for sending. Renaming first means two hooks firing at once cannot both send it. */
function claimQueue() {
  const claimed = `${QUEUE_FILE}.${process.pid}`
  try {
    renameSync(QUEUE_FILE, claimed)
  } catch {
    return { events: [], claimed: null }
  }
  try {
    const events = readFileSync(claimed, 'utf8').split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
    return { events, claimed }
  } catch {
    return { events: [], claimed }
  }
}

/** Send events (plus anything queued). Never throws. Resolves to true when delivered. */
export async function send(events, config = loadConfig()) {
  if (!config.enabled || !events.length) return false
  const { events: queued, claimed } = claimQueue()
  // An id per event, fixed before the first attempt, so a retry is recognised as one.
  const batch = [...queued, ...events.map((e) => (e.id ? e : { ...e, id: randomUUID() }))]
  const done = (ok) => {
    if (claimed) {
      try { rmSync(claimed, { force: true }) } catch {}
    }
    if (!ok) enqueue(batch)
    return ok
  }
  try {
    const res = await fetch(`${config.url}/api/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(config.token ? { authorization: `Bearer ${config.token}` } : {}),
      },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    // 4xx other than 401 means the events are bad, not the network: retrying will not help.
    return done(res.ok || (res.status >= 400 && res.status < 500 && res.status !== 401))
  } catch {
    return done(false)
  }
}
