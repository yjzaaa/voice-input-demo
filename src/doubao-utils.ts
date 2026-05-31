/**
 * 豆包 ASR 工具函数（纯数据处理，无外部依赖）
 *
 * 负责将 PCM 音频数据编码为火山引擎豆包协议格式的 WebSocket 帧。
 * 包含两个核心函数和一个常量：
 * - floatTo16BitPcm: Float32Array → Int16Array（PCM 格式转换）
 * - buildAudioFrame: Buffer → 豆包协议帧（含帧头、标志位）
 * - CHUNK: 每个 WebSocket 帧的最大音频字节数
 */

/** 每次 WebSocket 发送的最大 chunk 字节数 */
export const CHUNK = 6400

/**
 * 将 Float32Array 转换为 16-bit PCM ArrayBuffer
 *
 * @param input - Float32Array 音频数据（范围 -1.0 ~ 1.0）
 * @returns ArrayBuffer（16-bit 小端序 PCM）
 *
 * 转换公式：
 *   非负数: output = input * 0x7FFF  (32767)
 *   负数:   output = input * 0x8000  (-32768)
 */
export function floatTo16BitPcm(input: Float32Array): ArrayBuffer {
  const buf = new ArrayBuffer(input.length * 2)
  const view = new DataView(buf)
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]))       // 钳位到 [-1, 1]
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true)  // 小端序写入
  }
  return buf
}

/**
 * 构建豆包 ASR WebSocket 音频帧
 *
 * 帧格式（火山引擎 V1 协议）：
 *   [4字节总长度][4字节协议版本+标志(0x01 0x00 0x00 0x00)][8字节帧头][音频数据]
 *   帧头: 4字节版本(0x01) + 4字节标志(0x00=普通 / 0x04=最后一帧)
 *
 * @param audio - 音频 Buffer
 * @param isLast - 是否为最后一帧
 * @returns Buffer（完整帧）
 */
export function buildAudioFrame(audio: Buffer, isLast: boolean): Buffer {
  const FLAG = isLast ? 0x04 : 0x00            // 标志位: 0x04 表示最后一帧
  const header = Buffer.alloc(8)
  header.writeUInt32BE(0x01, 0)                  // 协议版本号
  header.writeUInt32BE(FLAG, 4)                  // 标志

  const body = Buffer.from(audio)
  const payload = Buffer.concat([header, body])  // 帧头 + 音频数据

  // 前缀: 4 字节总长度（小端序）
  const len = Buffer.alloc(4)
  len.writeUInt32BE(payload.length + 4, 0)
  return Buffer.concat([len, Buffer.from([0x01, 0x00, 0x00, 0x00]), payload])
}
