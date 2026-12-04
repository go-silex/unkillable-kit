import { scheduled as runScheduled } from '@kit/production-alerts'

const scheduled: typeof runScheduled = (controller, env) => runScheduled(controller, env)

export default { scheduled }
