export const LABELS = {
  active: 'Active',
  cancelled: 'Cancelled',
  dateTime: 'Publication date and time',
  deleteSchedule: 'Delete schedule',
  failed: 'Failed',
  overviewNav: 'Scheduled drafts',
  overviewTitle: 'Scheduled drafts',
  paused: 'Paused',
  pauseToEdit: 'Pause to edit',
  published: 'Published',
  publishNow: 'Publish now',
  schedule: 'Schedule',
  scheduled: 'Scheduled',
  schedulePublish: 'Schedule publish',
  timeZone: 'Time zone',
} as const

export const STATUS_LABELS = {
  cancelled: LABELS.cancelled,
  failed: LABELS.failed,
  paused: LABELS.paused,
  published: LABELS.published,
  scheduled: LABELS.scheduled,
} as const

export const CONFIRM_DELETE = {
  body: 'The document stays a draft and you can edit it again.',
  confirmLabel: LABELS.deleteSchedule,
  heading: `${LABELS.deleteSchedule}?`,
} as const

export const CONFIRM_PUBLISH = {
  body: 'This publishes the draft immediately. The schedule is completed.',
  confirmLabel: LABELS.publishNow,
  heading: `${LABELS.publishNow}?`,
} as const

export const OVERVIEW_EMPTY_ACTIVE =
  'Nothing is scheduled. Open a draft and choose Schedule publish.'
export const OVERVIEW_EMPTY_OTHER = 'No schedules with this status.'
export const OVERVIEW_OVERDUE_NOTICE =
  'Some schedules are past their time. Check that a job runner is active for this site.'

export const ACTION_RESULTS = {
  cancel: 'Schedule deleted.',
  pause: 'Schedule paused.',
  'publish-now': 'Published.',
} as const
