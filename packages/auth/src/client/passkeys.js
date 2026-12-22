// navigator.credentials with the JSON a server sends and expects. Browsers
// have parseCreationOptionsFromJSON() and toJSON() for this, but only since
// 2025; this works in every browser with passkeys.

const toBytes = (text) => {
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'))
  return Uint8Array.from(binary, (c) => c.charCodeAt(0))
}
const toText = (buffer) => {
  let binary = ''
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
const withBytes = (list = []) => list.map((c) => ({ ...c, id: toBytes(c.id) }))

/** Whether this browser has passkeys at all. */
export const passkeysSupported = () => typeof PublicKeyCredential !== 'undefined' && Boolean(globalThis.navigator?.credentials)

/** Asks the device for a new passkey; resolves to what the server checks. */
export async function createPasskey(options, credentials = globalThis.navigator?.credentials) {
  const publicKey = {
    ...options,
    challenge: toBytes(options.challenge),
    user: { ...options.user, id: toBytes(options.user.id) },
    excludeCredentials: withBytes(options.excludeCredentials),
  }
  const made = await credentials.create({ publicKey })
  return {
    id: made.id,
    rawId: made.id,
    type: made.type,
    response: {
      clientDataJSON: toText(made.response.clientDataJSON),
      attestationObject: toText(made.response.attestationObject),
      transports: made.response.getTransports?.() ?? [],
    },
  }
}

/** Asks the device to sign in with a passkey it has for this site. */
export async function usePasskey(options, credentials = globalThis.navigator?.credentials) {
  const publicKey = { ...options, challenge: toBytes(options.challenge), allowCredentials: withBytes(options.allowCredentials) }
  const answer = await credentials.get({ publicKey })
  const { clientDataJSON, authenticatorData, signature, userHandle } = answer.response
  return {
    id: answer.id,
    rawId: answer.id,
    type: answer.type,
    response: {
      clientDataJSON: toText(clientDataJSON),
      authenticatorData: toText(authenticatorData),
      signature: toText(signature),
      ...(userHandle ? { userHandle: toText(userHandle) } : {}),
    },
  }
}
