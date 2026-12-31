import type { TaskStatus } from '@boss-agent/contracts'


const TERMINAL: ReadonlySet<TaskStatus> = new Set(['succeeded', 'failed', 'cancelled'])

const ALLOWED: Record<TaskStatus, ReadonlySet<TaskStatus>> = {
  running: new Set(['succeeded', 'failed', 'cancelled']),
  succeeded: new Set(),
  failed: new Set(),
  cancelled: new Set(),
}

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return ALLOWED[from]?.has(to) ?? false
}

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL.has(status)
}
