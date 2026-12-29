/**
 * An isolated software authenticator for passkey tests: ES256 keys, `none` attestation and
 * assertions, built from `node:crypto`. Tests choose what a real browser would enforce or report.
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest()

const FLAGS = { present: 0x01, verified: 0x04, attested: 0x40 }

type Ceremony = {
  challenge: string
  /** Origin the browser reports. */
  origin: string
  /** `false` answers with presence only, as if the User was not verified. */
  userVerified?: boolean
}

/** One credential, scoped to `rpId` as an authenticator scopes it. */
export function createAuthenticator(rpId = 'app.example.test') {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const id = randomBytes(32)
  const jwk = publicKey.export({ format: 'jwk' })
  const point = (value: string | undefined) => Buffer.from(value ?? '', 'base64url')
  // COSE_Key { kty: EC2, alg: ES256, crv: P-256, x, y }
  const coseKey = Buffer.concat([
    Buffer.from('a5010203262001215820', 'hex'),
    point(jwk.x),
    Buffer.from('225820', 'hex'),
    point(jwk.y),
  ])
  let counter = 0

  function authenticatorData(flags: number, attested = Buffer.alloc(0)) {
    const count = Buffer.alloc(4)
    count.writeUInt32BE(counter)
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), count, attested])
  }
  const userFlags = (verified = true) => FLAGS.present | (verified ? FLAGS.verified : 0)
  const clientData = (type: string, { challenge, origin }: Ceremony) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  const credential = (response: Record<string, unknown>) => ({
    id: id.toString('base64url'),
    rawId: id.toString('base64url'),
    type: 'public-key',
    clientExtensionResults: {},
    response,
  })

  return {
    id: id.toString('base64url'),
    /** The stored form of the public key. */
    publicKey: coseKey.toString('base64'),
    register(ceremony: Ceremony) {
      const length = Buffer.alloc(2)
      length.writeUInt16BE(id.length)
      const data = authenticatorData(
        userFlags(ceremony.userVerified) | FLAGS.attested,
        Buffer.concat([Buffer.alloc(16), length, id, coseKey]),
      )
      // CBOR { fmt: 'none', attStmt: {}, authData }
      const attestationObject = Buffer.concat([
        Buffer.from([0xa3, 0x63]),
        Buffer.from('fmt'),
        Buffer.from([0x64]),
        Buffer.from('none'),
        Buffer.from([0x67]),
        Buffer.from('attStmt'),
        Buffer.from([0xa0, 0x68]),
        Buffer.from('authData'),
        Buffer.from([0x58, data.length]),
        data,
      ])
      return credential({
        clientDataJSON: clientData('webauthn.create', ceremony).toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['internal'],
      })
    },
    assert(ceremony: Ceremony) {
      counter += 1
      const data = authenticatorData(userFlags(ceremony.userVerified))
      const client = clientData('webauthn.get', ceremony)
      return credential({
        clientDataJSON: client.toString('base64url'),
        authenticatorData: data.toString('base64url'),
        signature: sign('sha256', Buffer.concat([data, sha256(client)]), privateKey).toString(
          'base64url',
        ),
      })
    },
  }
}

export type Authenticator = ReturnType<typeof createAuthenticator>
