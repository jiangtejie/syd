/**
 * ISAAC-64 伪随机流（Bob Jenkins 的公开算法实现）。
 *
 * 微信朋友圈 CDN 图片的 key 是 64 位数值；把它作为 seed 生成 Big-Endian
 * keystream，再与响应体逐字节 XOR。这里只实现 WeChat 需要的部分，不引入 wasm。
 */

const MASK = 0xffffffffffffffffn

function mix(state: {
  a: bigint
  b: bigint
  c: bigint
  d: bigint
  e: bigint
  f: bigint
  g: bigint
  h: bigint
}): void {
  state.a = (state.a - state.e) & MASK
  state.f ^= state.h >> 9n
  state.h = (state.h + state.a) & MASK
  state.b = (state.b - state.f) & MASK
  state.g ^= (state.a << 9n) & MASK
  state.a = (state.a + state.b) & MASK
  state.c = (state.c - state.g) & MASK
  state.h ^= state.b >> 23n
  state.b = (state.b + state.c) & MASK
  state.d = (state.d - state.h) & MASK
  state.a ^= (state.c << 15n) & MASK
  state.c = (state.c + state.d) & MASK
  state.e = (state.e - state.a) & MASK
  state.b ^= state.d >> 14n
  state.d = (state.d + state.e) & MASK
  state.f = (state.f - state.b) & MASK
  state.c ^= (state.e << 20n) & MASK
  state.e = (state.e + state.f) & MASK
  state.g = (state.g - state.c) & MASK
  state.d ^= state.f >> 17n
  state.f = (state.f + state.g) & MASK
  state.h = (state.h - state.d) & MASK
  state.e ^= (state.g << 14n) & MASK
  state.g = (state.g + state.h) & MASK
}

export class Isaac64 {
  private mem = new BigUint64Array(256)
  private rsl = new BigUint64Array(256)
  private a = 0n
  private b = 0n
  private c = 0n
  private randcnt = 0

  constructor(seed: string | number | bigint) {
    this.rsl.fill(0n)
    this.rsl[0] = BigInt(seed)
    this.init(true)
  }

  private init(withSeed: boolean): void {
    const st = {
      a: 0x9e3779b97f4a7c13n,
      b: 0x9e3779b97f4a7c13n,
      c: 0x9e3779b97f4a7c13n,
      d: 0x9e3779b97f4a7c13n,
      e: 0x9e3779b97f4a7c13n,
      f: 0x9e3779b97f4a7c13n,
      g: 0x9e3779b97f4a7c13n,
      h: 0x9e3779b97f4a7c13n
    }
    for (let i = 0; i < 4; i++) mix(st)

    for (let i = 0; i < 256; i += 8) {
      if (withSeed) {
        st.a = (st.a + this.rsl[i]) & MASK
        st.b = (st.b + this.rsl[i + 1]) & MASK
        st.c = (st.c + this.rsl[i + 2]) & MASK
        st.d = (st.d + this.rsl[i + 3]) & MASK
        st.e = (st.e + this.rsl[i + 4]) & MASK
        st.f = (st.f + this.rsl[i + 5]) & MASK
        st.g = (st.g + this.rsl[i + 6]) & MASK
        st.h = (st.h + this.rsl[i + 7]) & MASK
      }
      mix(st)
      this.mem[i] = st.a
      this.mem[i + 1] = st.b
      this.mem[i + 2] = st.c
      this.mem[i + 3] = st.d
      this.mem[i + 4] = st.e
      this.mem[i + 5] = st.f
      this.mem[i + 6] = st.g
      this.mem[i + 7] = st.h
    }

    if (withSeed) {
      for (let i = 0; i < 256; i += 8) {
        st.a = (st.a + this.mem[i]) & MASK
        st.b = (st.b + this.mem[i + 1]) & MASK
        st.c = (st.c + this.mem[i + 2]) & MASK
        st.d = (st.d + this.mem[i + 3]) & MASK
        st.e = (st.e + this.mem[i + 4]) & MASK
        st.f = (st.f + this.mem[i + 5]) & MASK
        st.g = (st.g + this.mem[i + 6]) & MASK
        st.h = (st.h + this.mem[i + 7]) & MASK
        mix(st)
        this.mem[i] = st.a
        this.mem[i + 1] = st.b
        this.mem[i + 2] = st.c
        this.mem[i + 3] = st.d
        this.mem[i + 4] = st.e
        this.mem[i + 5] = st.f
        this.mem[i + 6] = st.g
        this.mem[i + 7] = st.h
      }
    }

    this.generate()
    this.randcnt = 256
  }

  private generate(): void {
    this.c = (this.c + 1n) & MASK
    this.b = (this.b + this.c) & MASK
    for (let i = 0; i < 256; i++) {
      const x = this.mem[i]
      switch (i & 3) {
        case 0:
          this.a = (this.a ^ (((this.a << 21n) & MASK) ^ MASK)) & MASK
          break
        case 1:
          this.a = (this.a ^ (this.a >> 5n)) & MASK
          break
        case 2:
          this.a = (this.a ^ ((this.a << 12n) & MASK)) & MASK
          break
        default:
          this.a = (this.a ^ (this.a >> 33n)) & MASK
      }
      this.a = (this.mem[(i + 128) & 255] + this.a) & MASK
      const y = (this.mem[Number((x >> 3n) & 0xffn)] + this.a + this.b) & MASK
      this.mem[i] = y
      this.b = (this.mem[Number((y >> 11n) & 0xffn)] + x) & MASK
      this.rsl[i] = this.b
    }
  }

  private next(): bigint {
    if (this.randcnt === 0) {
      this.generate()
      this.randcnt = 256
    }
    return this.rsl[--this.randcnt]
  }

  /** WeChat 按 64 位大端输出；末尾不足 8 字节取高字节 */
  keystreamBE(size: number): Buffer {
    const out = Buffer.allocUnsafe(size)
    const full = Math.floor(size / 8)
    for (let i = 0; i < full; i++) out.writeBigUInt64BE(this.next(), i * 8)
    const rest = size % 8
    if (rest > 0) {
      const tmp = Buffer.allocUnsafe(8)
      tmp.writeBigUInt64BE(this.next(), 0)
      tmp.copy(out, full * 8, 0, rest)
    }
    return out
  }
}

/** 用 key 解一段 SNS 图片/视频头；key 非数字时原样返回 */
export function xorIsaac64(data: Buffer, key: string | number | undefined): Buffer {
  const text = key === undefined || key === null ? '' : String(key).trim()
  if (!/^[0-9]+$/.test(text) || text === '0') return data
  const stream = new Isaac64(text).keystreamBE(data.length)
  const out = Buffer.allocUnsafe(data.length)
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ stream[i]
  return out
}
