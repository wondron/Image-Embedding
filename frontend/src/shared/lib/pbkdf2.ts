/**
 * PBKDF2-HMAC-SHA256：把口令变成不可逆的摘要，本地账户用它保存密码（见 entities/account）。
 *
 * 浏览器的 `crypto.subtle` 只在安全上下文（HTTPS、localhost）里有；用 HTTP 的局域网地址打开页面时
 * 没有它，所以这里带一份纯 JS 实现。两条路算出的结果相同：同一个账户换一种方式打开页面仍能登录。
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])
const INITIAL = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])
const BLOCK_BYTES = 64
const DIGEST_BYTES = 32
/** HMAC 里层、外层的第二块：32 字节摘要接在 64 字节的密钥块后面，共 96 字节。 */
const SECOND_BLOCK_BITS = (BLOCK_BYTES + DIGEST_BYTES) * 8

/** 把 w[0..15] 这一块压进 state（原地更新）；w[16..63] 是工作区。 */
function compress(state: Uint32Array, w: Uint32Array): void {
  for (let i = 16; i < 64; i++) {
    const x = w[i - 15]
    const y = w[i - 2]
    const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)
    const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
  }
  let a = state[0] | 0
  let b = state[1] | 0
  let c = state[2] | 0
  let d = state[3] | 0
  let e = state[4] | 0
  let f = state[5] | 0
  let g = state[6] | 0
  let h = state[7] | 0
  for (let i = 0; i < 64; i++) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
    const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
    const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0
    h = g
    g = f
    f = e
    e = (d + t1) | 0
    d = c
    c = b
    b = a
    a = (t1 + t2) | 0
  }
  state[0] = (state[0] + a) | 0
  state[1] = (state[1] + b) | 0
  state[2] = (state[2] + c) | 0
  state[3] = (state[3] + d) | 0
  state[4] = (state[4] + e) | 0
  state[5] = (state[5] + f) | 0
  state[6] = (state[6] + g) | 0
  state[7] = (state[7] + h) | 0
}

/**
 * 从 `start` 这个中间状态接着算完 `data` 的 SHA-256（`start` 之前已经吸收了 `absorbed` 字节，
 * 必须是 64 的倍数）。返回 8 个字的状态，`start` 不变。
 */
function digestFrom(start: Uint32Array, data: Uint8Array, absorbed: number): Uint32Array {
  const state = Uint32Array.from(start)
  const w = new Uint32Array(64)
  // 填充：0x80、若干个 0、64 位的总比特数（大端）
  const padded = new Uint8Array(Math.ceil((data.length + 9) / BLOCK_BYTES) * BLOCK_BYTES)
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  const bits = (absorbed + data.length) * 8
  view.setUint32(padded.length - 8, Math.floor(bits / 0x1_0000_0000))
  view.setUint32(padded.length - 4, bits >>> 0)
  for (let offset = 0; offset < padded.length; offset += BLOCK_BYTES) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    compress(state, w)
  }
  return state
}

function wordsToBytes(words: Uint32Array): Uint8Array {
  const bytes = new Uint8Array(words.length * 4)
  const view = new DataView(bytes.buffer)
  words.forEach((word, index) => view.setUint32(index * 4, word))
  return bytes
}

/** SHA-256 摘要（32 字节）。 */
export function sha256(data: Uint8Array): Uint8Array {
  return wordsToBytes(digestFrom(INITIAL, data, 0))
}

/** 密钥和 `pad` 逐字节异或成一个 64 字节的块，压进初始状态：HMAC 里层或外层的起点。 */
function keyedState(key: Uint8Array, pad: number): Uint32Array {
  const block = new Uint8Array(BLOCK_BYTES).fill(pad)
  key.forEach((byte, index) => { block[index] ^= byte })
  const view = new DataView(block.buffer)
  const state = Uint32Array.from(INITIAL)
  const w = new Uint32Array(64)
  for (let i = 0; i < 16; i++) w[i] = view.getUint32(i * 4)
  compress(state, w)
  return state
}

/**
 * PBKDF2-HMAC-SHA256 的纯 JS 实现，同步计算（十万次迭代约零点几秒，期间页面不响应）。
 * 能用 `crypto.subtle` 时用 pbkdf2Sha256，它不占主线程。
 */
export function pbkdf2Sha256Sync(password: Uint8Array, salt: Uint8Array, iterations: number, length = DIGEST_BYTES): Uint8Array {
  if (!Number.isInteger(iterations) || iterations < 1) throw new RangeError('iterations 必须是正整数')
  if (!Number.isInteger(length) || length < 1) throw new RangeError('length 必须是正整数')
  // 超过一块的密钥先取摘要（HMAC 的规定）
  const key = password.length > BLOCK_BYTES ? sha256(password) : password
  const inner = keyedState(key, 0x36)
  const outer = keyedState(key, 0x5c)
  const output = new Uint8Array(length)
  const state = new Uint32Array(8)
  const w = new Uint32Array(64)
  const message = new Uint8Array(salt.length + 4)
  message.set(salt)
  const counter = new DataView(message.buffer, salt.length)

  /** 把 8 个字的摘要 `words` 当作第二块，从 `start` 接着算，结果留在 state 里。 */
  function finishBlock(start: Uint32Array, words: Uint32Array): void {
    state.set(start)
    w.set(words)
    w[8] = 0x80000000
    w.fill(0, 9, 15)
    w[15] = SECOND_BLOCK_BITS
    compress(state, w)
  }

  for (let block = 1, offset = 0; offset < length; block++, offset += DIGEST_BYTES) {
    counter.setUint32(0, block)
    // U1 = HMAC(口令, 盐 ‖ 块序号)
    const u = digestFrom(outer, wordsToBytes(digestFrom(inner, message, BLOCK_BYTES)), BLOCK_BYTES)
    const t = Uint32Array.from(u)
    // Un = HMAC(口令, Un-1)：摘要正好一块，里外各压缩一次
    for (let round = 1; round < iterations; round++) {
      finishBlock(inner, u)
      u.set(state)
      finishBlock(outer, u)
      u.set(state)
      for (let i = 0; i < 8; i++) t[i] ^= u[i]
    }
    output.set(wordsToBytes(t).subarray(0, length - offset), offset)
  }
  return output
}

/** 浏览器的 `crypto.subtle`；不在安全上下文里（或环境没有）时为 null。 */
function subtleCrypto(): SubtleCrypto | null {
  try {
    const subtle = globalThis.crypto?.subtle
    return subtle && typeof subtle.importKey === 'function' ? subtle : null
  } catch {
    return null
  }
}

/**
 * PBKDF2-HMAC-SHA256：有 `crypto.subtle` 时用它，否则（或它出错时）用纯 JS 实现，结果相同。
 * `password` 是口令的字节（见 passwordBytes）。
 */
export async function pbkdf2Sha256(password: Uint8Array, salt: Uint8Array, iterations: number, length = DIGEST_BYTES): Promise<Uint8Array> {
  const subtle = subtleCrypto()
  if (subtle) {
    try {
      const key = await subtle.importKey('raw', password, 'PBKDF2', false, ['deriveBits'])
      const bits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, length * 8)
      return new Uint8Array(bits)
    } catch { /* 这个环境的实现不支持：改用纯 JS */ }
  }
  // 让出一次主线程，调用方的「正在处理」先画出来
  await new Promise<void>(resolve => { setTimeout(resolve, 0) })
  return pbkdf2Sha256Sync(password, salt, iterations, length)
}

/**
 * 口令的字节：先做 NFKC 归一（全角的「１２３」和半角的「123」是同一个口令，输入法切换不会让人
 * 登不上），再按 UTF-8 编码。
 */
export function passwordBytes(password: string): Uint8Array {
  return new TextEncoder().encode(password.normalize('NFKC'))
}

/** 随机字节。`crypto.getRandomValues` 不要求安全上下文；连它都没有时退回 Math.random。 */
export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  try {
    globalThis.crypto.getRandomValues(bytes)
  } catch {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  return bytes
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

/** 十六进制串对应的字节；不是成对的十六进制字符时为 null。 */
export function fromHex(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/** 两段字节是否相同；比较时间不随第一个不同的位置变化。 */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let difference = 0
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i]
  return difference === 0
}
