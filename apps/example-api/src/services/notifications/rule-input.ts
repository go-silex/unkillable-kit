import { AppError } from '@kit/core'
import { type Rule, validateNotificationRule } from '@kit/notifications'
import type { RuleScope } from '@kit/notifications/repos'
import { notificationsDogfoodRegistry } from '../../lib/notifications-dogfood'

export function validateRuleInput(level: RuleScope['level'], rule: Rule): Rule {
  try {
    return validateNotificationRule({ registry: notificationsDogfoodRegistry, level, rule })
  } catch (error) {
    if (error instanceof TypeError) throw AppError.validation('Invalid notification rule')
    throw error
  }
}
