/** 密码的保存和核对：存储里只有加盐的摘要，没有密码本身。 */
import { equalBytes, fromHex, passwordBytes, pbkdf2Sha256, randomBytes, toHex } from '../../shared/lib/pbkdf2'
import { PASSWORD_ITERATIONS_MAX, type PasswordRecord } from './model'

/**
 * 新摘要用的迭代次数。没有 crypto.subtle 时用纯 JS 算，这个数在开发机上约 0.15 秒；
 * 摘要里记着自己的次数，以后调大不影响已有账户。
 */
export const PASSWORD_ITERATIONS = 200_000
const SALT_BYTES = 16

export async function hashPassword(password: string, iterations = PASSWORD_ITERATIONS): Promise<PasswordRecord> {
  const salt = randomBytes(SALT_BYTES)
  const hash = await pbkdf2Sha256(passwordBytes(password), salt, iterations)
  return { algorithm: 'pbkdf2-sha256', iterations, salt: toHex(salt), hash: toHex(hash) }
}

/** `password` 是不是 `record` 记下的那个密码。记录读不懂时为 false。 */
export async function verifyPassword(password: string, record: PasswordRecord): Promise<boolean> {
  const salt = fromHex(record.salt)
  const expected = fromHex(record.hash)
  if (!salt || !expected || !expected.length) return false
  if (!Number.isInteger(record.iterations) || record.iterations < 1 || record.iterations > PASSWORD_ITERATIONS_MAX) return false
  const actual = await pbkdf2Sha256(passwordBytes(password), salt, record.iterations, expected.length)
  return equalBytes(actual, expected)
}

/** 两个口令按保存时的归一方式比较是否相同（内置管理员的初始密码、「新密码不能和当前密码相同」用）。 */
export function samePassword(a: string, b: string): boolean {
  return equalBytes(passwordBytes(a), passwordBytes(b))
}
