// The arena event protocol, version 1: what a collector may send to POST /api/events.
//
// This is the whole contract between this collector and an arena server. The server accepts
// exactly these shapes and drops anything else, so the checks here are the collector's
// promise: names and booleans only, never prompts, commands, paths, output or code.
//
//   { id?, ts, user, team, harness, session, repo, branch, type, data: { ...DATA_KEYS } }

export const PROTOCOL_VERSION = 1

export const EVENT_TYPES = [
  'session.start', 'session.end',
  'prompt', // the person sent a message: a turn starts
  'tool.start', 'tool.end',
  'agent.waiting', // the agent needs the person (permission prompt, idle at input)
  'turn.end', // the agent finished answering
  'subagent.start', 'subagent.end',
  'error', // the agent itself failed (API error, crash), not a failing test
]

/** The only keys `data` may carry. Strings are short labels; `ok` is a boolean. */
export const DATA_KEYS = ['tool', 'category', 'reason', 'agentId', 'agentType', 'title', 'ok', 'localHour']

const TOP_KEYS = new Set(['id', 'ts', 'user', 'team', 'harness', 'session', 'repo', 'branch', 'type', 'data'])

/** Returns a list of problems with an event; empty means it is a valid protocol-v1 event. */
export function checkEvent(e) {
  const problems = []
  if (!e || typeof e !== 'object') return ['not an object']
  if (!EVENT_TYPES.includes(e.type)) problems.push(`unknown type ${e.type}`)
  if (!e.session) problems.push('no session')
  for (const k of Object.keys(e)) if (!TOP_KEYS.has(k)) problems.push(`unexpected key ${k}`)
  if (e.id != null && !/^[\w-]{8,64}$/.test(e.id)) problems.push('bad id')
  for (const [k, v] of Object.entries(e.data ?? {})) {
    if (!DATA_KEYS.includes(k)) problems.push(`unexpected data key ${k}`)
    else if (k === 'ok' ? typeof v !== 'boolean' : k === 'localHour' ? !Number.isInteger(v) : typeof v !== 'string' || v.length > 120) {
      problems.push(`bad value for ${k}`)
    }
  }
  return problems
}
