export type SkillPanelErrorCode =
  | 'not_found'
  | 'conflict'
  | 'invalid_params'
  | 'action_failed'
  | 'timeout'
  | 'unavailable'

/** Errors whose `code` is a host error code reach the panel with that code. */
export class SkillPanelError extends Error {
  readonly code: SkillPanelErrorCode

  constructor(code: SkillPanelErrorCode, message: string) {
    super(message)
    this.name = 'SkillPanelError'
    this.code = code
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
