type Step = { targetType: string; targetId: string; waitMinutes: number }

const TARGETS = { schedule: 'onCallSchedule', channel: 'notificationProvider' } as const
const targetOf = (step: Step) => TARGETS[step.targetType as keyof typeof TARGETS] as (typeof TARGETS)[keyof typeof TARGETS] | undefined
const stepsOf = (definition: Record<string, unknown>) => (Array.isArray(definition.steps) ? definition.steps : []) as Step[]

/** The schedules and notification providers a policy pages. A person is not a config resource. */
export const stepLinks = (definition: Record<string, unknown>) => stepsOf(definition).flatMap((step) => {
  const type = targetOf(step)
  return type ? [[type, step.targetId] as [typeof type, string]] : []
})

/** The steps with each schedule and provider reference replaced by its ID. */
export const withStepTargets = (definition: Record<string, unknown>, resolve: (type: 'onCallSchedule' | 'notificationProvider', ref: string) => string): Step[] =>
  stepsOf(definition).map((step) => {
    const type = targetOf(step)
    return type ? { ...step, targetId: resolve(type, step.targetId).toLowerCase() } : step
  })
