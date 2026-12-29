export type EmailTransport = 'log' | 'smtp' | 'cf' | 'resend'

export class EmailPolicyError extends Error {
  constructor(
    readonly code:
      | 'EMAIL_ADDRESS_INVALID'
      | 'EMAIL_RECIPIENT_ADDRESS_INVALID'
      | 'EMAIL_RECIPIENT_DOMAIN_NOT_ALLOWED',
    message: string,
  ) {
    super(message)
    this.name = 'EmailPolicyError'
  }
}

export type EmailPort = {
  send(input: {
    to: string
    subject: string
    text: string
    html?: string
    /**
     * Set by the Kit operation, never by caller input; absent on every ordinary send. Transports
     * never read it; an App port may apply a distinct recipient policy above them (ADR-0031 D8).
     */
    purpose?: 'address-proof' | 'recovery'
  }): Promise<{ ok: boolean; transport: string }>
}

export type EmailEnvelope = Omit<Parameters<EmailPort['send']>[0], 'purpose'>
