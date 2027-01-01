// SPDX-License-Identifier: AGPL-3.0-only
//
// AES-256-GCM field encryption matching apps/api/src/github/app-credentials.ts
// (encryptField / decryptField). packages/db cannot import the API keyring, so
// this module uses MASTER_KEY from the environment — the same 32-byte base64
// key the API already provisions for secrets and project_env_vars.
//
import { randomBytes } from "node:crypto"

function toUint8Array(src: Uint8Array | Buffer): Uint8Array<ArrayBuffer> {
  const copy = Buffer.from(src)
  return new Uint8Array(
    copy.buffer,
    copy.byteOffset,
    copy.byteLength
  ) as Uint8Array<ArrayBuffer>
}

async function deriveCryptoKey(masterKey: string): Promise<CryptoKey> {
  const raw = toUint8Array(Buffer.from(masterKey, "base64"))
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ])
}

export function loadMasterKeyFromEnv(
  masterKey = Bun.env["MASTER_KEY"]
): string {
  if (!masterKey) {
    throw new Error(
      "[field-crypto] MASTER_KEY is required to encrypt or decrypt env_vars"
    )
  }
  return masterKey
}

export async function encryptField(
  plaintext: string,
  masterKey = loadMasterKeyFromEnv()
): Promise<{ enc: Buffer; nonce: Buffer }> {
  const cryptoKey = await deriveCryptoKey(masterKey)
  const nonce = randomBytes(12)
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toUint8Array(nonce) },
    cryptoKey,
    new TextEncoder().encode(plaintext)
  )
  return { enc: Buffer.from(cipherBuffer), nonce }
}

export async function decryptField(
  enc: Buffer,
  nonce: Buffer,
  masterKey = loadMasterKeyFromEnv()
): Promise<string> {
  const cryptoKey = await deriveCryptoKey(masterKey)
  const plainBuffer = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toUint8Array(nonce) },
    cryptoKey,
    toUint8Array(enc)
  )
  return new TextDecoder().decode(plainBuffer)
}
