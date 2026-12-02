export const ALL_AGENTS = "*"

// Exact, case-sensitive match. "*" anywhere in the list means every agent,
// including a call with no agent name. Without "*", an unknown agent never matches.
export function isAgentIncluded(included: readonly string[], agent: string | undefined): boolean {
  if (included.includes(ALL_AGENTS)) return true
  if (agent === undefined) return false
  return included.includes(agent)
}
