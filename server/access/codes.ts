import { createHmac, randomBytes } from 'node:crypto'
import { grantCodePattern } from '../../contracts/grants.js'
import { IdentityError } from '../identity/guard.js'

const format = new RegExp(grantCodePattern)

export function newGrantCode(): string {
  return randomBytes(32).toString('base64url')
}

export function digestGrantCode(key: Buffer, code: string): Buffer {
  if (typeof code !== 'string' || code.length !== 43 || !format.test(code)) throw new IdentityError(422)
  return createHmac('sha256', key).update('night-ferry:grant-code:v1\0').update(code).digest()
}
