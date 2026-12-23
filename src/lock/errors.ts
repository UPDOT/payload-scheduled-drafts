import { APIError } from 'payload'

export class ScheduledLockError extends APIError {
  constructor() {
    super('This document is scheduled to publish. Pause the schedule to edit it.', 423, null, true)
    this.name = 'ScheduledLockError'
  }
}
