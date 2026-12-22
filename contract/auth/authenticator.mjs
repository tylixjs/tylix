// A passkey device in software, for the vectors (scripts/auth-vectors.mjs),
// the contract (run.mjs) and @tylix/auth's tests: it answers the options a
// server gives as navigator.credentials.create() and .get() would, as JSON.
import crypto from 'node:crypto'

const b64 = (bytes) => Buffer.from(bytes).toString('base64url')
const sha256 = (data) => crypto.createHash('sha256').update(data).digest()

// ---- CBOR, only what an authenticator writes ----
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n])
  if (n < 256) return Buffer.from([(major << 5) | 24, n])
  return Buffer.from([(major << 5) | 25, n >> 8, n & 255])
}
export function cbor(value) {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value)
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)])
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])])
  return Buffer.concat([head(2, value.length), value])
}

export class Authenticator {
  constructor({ origin, alg = 'ES256', counts = false, verified = true } = {}) {
    Object.assign(this, { origin, alg, counts, verified, credentials: new Map() })
  }

  #flags({ created = false } = {}) {
    return 0x01 | (this.verified ? 0x04 : 0) | 0x08 | 0x10 | (created ? 0x40 : 0)
  }

  #data(rpId, flags, count, more = Buffer.alloc(0)) {
    const counter = Buffer.alloc(4)
    counter.writeUInt32BE(count)
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), counter, more])
  }

  #client(type, challenge) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }))
  }

  /** navigator.credentials.create({ publicKey: options }) */
  create(options) {
    const { publicKey, privateKey } =
      this.alg === 'ES256' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    const jwk = publicKey.export({ format: 'jwk' })
    const bytes = (v) => Buffer.from(v, 'base64url')
    const cose =
      this.alg === 'ES256'
        ? new Map([[1, 2], [3, -7], [-1, 1], [-2, bytes(jwk.x)], [-3, bytes(jwk.y)]])
        : new Map([[1, 3], [3, -257], [-1, bytes(jwk.n)], [-2, bytes(jwk.e)]])
    const id = crypto.randomBytes(32)
    const credential = { id: b64(id), rpId: options.rp.id, userHandle: options.user.id, privateKey, count: this.counts ? 1 : 0 }
    this.credentials.set(credential.id, credential)
    const length = Buffer.from([0, id.length])
    const data = this.#data(options.rp.id, this.#flags({ created: true }), credential.count, Buffer.concat([Buffer.alloc(16), length, id, cbor(cose)]))
    const attestation = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', data]]))
    return {
      id: credential.id,
      rawId: credential.id,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: { clientDataJSON: b64(this.#client('webauthn.create', options.challenge)), attestationObject: b64(attestation), transports: ['internal', 'hybrid'] },
    }
  }

  /** navigator.credentials.get({ publicKey: options }) */
  get(options, id = [...this.credentials.keys()].at(-1)) {
    const credential = this.credentials.get(id)
    if (this.counts) credential.count++
    const data = this.#data(options.rpId, this.#flags(), credential.count)
    const client = this.#client('webauthn.get', options.challenge)
    const signature = crypto.sign('sha256', Buffer.concat([data, sha256(client)]), credential.privateKey)
    return {
      id,
      rawId: id,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: { clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(signature), userHandle: credential.userHandle },
    }
  }
}
