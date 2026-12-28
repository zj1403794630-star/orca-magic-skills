import type { BlobData } from '../types'
import { base64ToBytes, bytesToBase64 } from './base64'

const encoder = new TextEncoder()

/** Returns null for binary bytes (NUL byte or invalid UTF-8). */
export function decodeUtf8Strict(bytes: Uint8Array): string | null {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return null
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

export function encodeBlob(bytes: Uint8Array): BlobData {
  const text = decodeUtf8Strict(bytes)
  if (text !== null) return { encoding: 'utf8', data: text }
  return { encoding: 'base64', data: bytesToBase64(bytes) }
}

export function blobToBytes(blob: BlobData): Uint8Array {
  if (blob.encoding === 'utf8') return encoder.encode(blob.data)
  return base64ToBytes(blob.data)
}

export function blobToText(blob: BlobData): string | null {
  if (blob.encoding === 'utf8') return blob.data
  return decodeUtf8Strict(base64ToBytes(blob.data))
}
