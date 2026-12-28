// Pure base64 helpers (no Node Buffer dependency) for binary files kept in snapshots.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const LOOKUP: Record<string, number> = {}
for (let i = 0; i < ALPHABET.length; i++) LOOKUP[ALPHABET[i]] = i

export function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    const triple = (b0 << 16) | (b1 << 8) | b2
    out += ALPHABET[(triple >> 18) & 63]
    out += ALPHABET[(triple >> 12) & 63]
    out += i + 1 < bytes.length ? ALPHABET[(triple >> 6) & 63] : '='
    out += i + 2 < bytes.length ? ALPHABET[triple & 63] : '='
  }
  return out
}

export function base64ToBytes(text: string): Uint8Array {
  const clean = text.replace(/[\r\n\s]/g, '')
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  const length = Math.floor((clean.length * 3) / 4) - padding
  const bytes = new Uint8Array(Math.max(0, length))
  let out = 0
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = LOOKUP[clean[i]] ?? 0
    const c1 = LOOKUP[clean[i + 1]] ?? 0
    const c2 = LOOKUP[clean[i + 2]] ?? 0
    const c3 = LOOKUP[clean[i + 3]] ?? 0
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    if (out < bytes.length) bytes[out++] = (triple >> 16) & 255
    if (out < bytes.length) bytes[out++] = (triple >> 8) & 255
    if (out < bytes.length) bytes[out++] = triple & 255
  }
  return bytes
}
