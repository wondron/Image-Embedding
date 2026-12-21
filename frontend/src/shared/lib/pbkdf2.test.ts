import { createHash, pbkdf2Sync } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { equalBytes, fromHex, passwordBytes, pbkdf2Sha256, pbkdf2Sha256Sync, randomBytes, sha256, toHex } from './pbkdf2'

const utf8 = (text: string) => new TextEncoder().encode(text)

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('sha256（纯 JS）', () => {
  it('和 Node 的实现一致，包括正好跨过一块的长度', () => {
    // 55、56 字节：填充在一块里放得下 / 放不下的分界；64、119、120：整块和两块的分界
    for (const length of [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 200]) {
      const data = Uint8Array.from({ length }, (_, index) => (index * 31 + 7) & 0xff)
      expect(toHex(sha256(data)), `${length} 字节`).toBe(createHash('sha256').update(data).digest('hex'))
    }
    expect(toHex(sha256(utf8('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

describe('pbkdf2Sha256Sync（纯 JS）', () => {
  it('算出 RFC 7914 第 11 节的两个测试向量', () => {
    expect(toHex(pbkdf2Sha256Sync(utf8('passwd'), utf8('salt'), 1, 64))).toBe(
      '55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783',
    )
    expect(toHex(pbkdf2Sha256Sync(utf8('Password'), utf8('NaCl'), 80000, 64))).toBe(
      '4ddcd8f60b98be21830cee5ef22701f9641a4418d04c0414aeff08876b34ab56a1d425a1225833549adb841b51c9b3176a272bdebba1d078478f62b397f33c8d',
    )
  })

  it('口令、盐、迭代次数和输出长度怎么变，都和 Node 的实现一致', () => {
    const cases: Array<[password: string, salt: string, iterations: number, length: number]> = [
      ['123456', '0123456789abcdef', 1, 32],
      ['123456', '0123456789abcdef', 2, 32],
      ['中文口令 🍅', '盐', 37, 32],
      ['', 'salt', 5, 20],
      ['p', '', 3, 32],
      // 口令超过 64 字节时先取摘要
      ['x'.repeat(65), 'salt', 4, 32],
      ['y'.repeat(200), 's'.repeat(100), 3, 70],
    ]
    for (const [password, salt, iterations, length] of cases) {
      expect(toHex(pbkdf2Sha256Sync(utf8(password), utf8(salt), iterations, length)), JSON.stringify([password.slice(0, 8), iterations, length]))
        .toBe(pbkdf2Sync(password, salt, iterations, length, 'sha256').toString('hex'))
    }
  })

  it('拒绝不是正整数的迭代次数和长度', () => {
    expect(() => pbkdf2Sha256Sync(utf8('a'), utf8('b'), 0)).toThrow(RangeError)
    expect(() => pbkdf2Sha256Sync(utf8('a'), utf8('b'), 1.5)).toThrow(RangeError)
    expect(() => pbkdf2Sha256Sync(utf8('a'), utf8('b'), 1, 0)).toThrow(RangeError)
  })
})

describe('pbkdf2Sha256', () => {
  const password = passwordBytes('123456')
  const salt = utf8('0123456789abcdef')
  const expected = pbkdf2Sync('123456', '0123456789abcdef', 1000, 32, 'sha256').toString('hex')

  it('有 crypto.subtle 时用它', async () => {
    const deriveBits = vi.spyOn(globalThis.crypto.subtle, 'deriveBits')
    expect(toHex(await pbkdf2Sha256(password, salt, 1000))).toBe(expected)
    expect(deriveBits).toHaveBeenCalledTimes(1)
    deriveBits.mockRestore()
  })

  it('没有 crypto.subtle（HTTP 的局域网地址）时用纯 JS，结果相同', async () => {
    vi.stubGlobal('crypto', { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) })
    expect(globalThis.crypto.subtle).toBeUndefined()
    expect(toHex(await pbkdf2Sha256(password, salt, 1000))).toBe(expected)
  })

  it('crypto.subtle 出错时退回纯 JS', async () => {
    const deriveBits = vi.spyOn(globalThis.crypto.subtle, 'deriveBits').mockRejectedValue(new Error('NotSupportedError'))
    expect(toHex(await pbkdf2Sha256(password, salt, 1000))).toBe(expected)
    deriveBits.mockRestore()
  })
})

describe('字节工具', () => {
  it('口令先做 NFKC 归一：全角和半角是同一个口令', () => {
    expect(toHex(passwordBytes('１２３ａｂｃ'))).toBe(toHex(passwordBytes('123abc')))
    expect(toHex(passwordBytes('密码'))).toBe(toHex(utf8('密码')))
    expect(toHex(passwordBytes('Abc'))).not.toBe(toHex(passwordBytes('abc')))
  })

  it('十六进制往返；不合法的串读成 null', () => {
    const bytes = Uint8Array.from([0, 1, 15, 16, 255])
    expect(toHex(bytes)).toBe('00010f10ff')
    expect(fromHex('00010f10ff')).toEqual(bytes)
    expect(fromHex('00010F10FF')).toEqual(bytes)
    expect(fromHex('')).toEqual(new Uint8Array(0))
    expect(fromHex('abc')).toBeNull()
    expect(fromHex('zz')).toBeNull()
  })

  it('equalBytes 只在内容和长度都相同时为真', () => {
    expect(equalBytes(Uint8Array.from([1, 2, 3]), Uint8Array.from([1, 2, 3]))).toBe(true)
    expect(equalBytes(Uint8Array.from([1, 2, 3]), Uint8Array.from([1, 2, 4]))).toBe(false)
    expect(equalBytes(Uint8Array.from([1, 2, 3]), Uint8Array.from([1, 2]))).toBe(false)
    expect(equalBytes(new Uint8Array(0), new Uint8Array(0))).toBe(true)
  })

  it('randomBytes 给出指定长度、每次不同的字节', () => {
    const a = randomBytes(16)
    const b = randomBytes(16)
    expect(a).toHaveLength(16)
    expect(toHex(a)).not.toBe(toHex(b))
  })
})
