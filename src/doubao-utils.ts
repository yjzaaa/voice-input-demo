/**
 * 豆包 ASR 工具函数（纯数据，无依赖）
 */

export const CHUNK = 6400

export function floatTo16BitPcm(input: Float32Array): ArrayBuffer {
  const buf = new ArrayBuffer(input.length * 2)
  const view = new DataView(buf)
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]))
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true)
  }
  return buf
}

export function buildAudioFrame(audio: Buffer, isLast: boolean): Buffer {
  const FLAG = isLast ? 0x04 : 0x00
  const header = Buffer.alloc(8)
  header.writeUInt32BE(0x01, 0)
  header.writeUInt32BE(FLAG, 4)
  const body = Buffer.from(audio)
  const payload = Buffer.concat([header, body])
  const len = Buffer.alloc(4)
  len.writeUInt32BE(payload.length + 4, 0)
  return Buffer.concat([len, Buffer.from([0x01, 0x00, 0x00, 0x00]), payload])
}
