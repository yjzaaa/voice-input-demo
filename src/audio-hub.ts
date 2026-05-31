/**
 * AudioHub — 麦克风单例广播器
 *
 * 核心设计原则：整个应用只调一次 getUserMedia。
 * AudioHub 负责采集麦克风音频，通过 subscribe() 广播给多个订阅者。
 * VAD 检测器和 ASR Session 各自独立订阅 PCM 帧，互不干扰。
 *
 * 特性：
 * - 幂等启动/停止
 * - 3 秒环形缓冲（供 VAD 检测器补发开头音频）
 * - 单帧处理器，不堆积音频数据
 */

import type { PcmFrame, PcmSubscriber } from './types'

/** AudioContext 构造函数（兼容不同浏览器前缀） */
const ACTX = (window as any).AudioContext ?? (window as any).webkitAudioContext as typeof AudioContext | undefined

export class AudioHub {
  /** 用户的麦克风 MediaStream */
  private stream: MediaStream | null = null
  /** Web Audio API 上下文 */
  private ctx: AudioContext | null = null
  /** ScriptProcessor 节点（实时音频处理） */
  private proc: ScriptProcessorNode | null = null
  /** 订阅者集合（VAD / ASR Session 等） */
  private subs = new Set<PcmSubscriber>()
  /** 是否正在运行 */
  private _running = false

  /**
   * 3 秒环形缓冲（16-bit PCM 单声道 @ 16000Hz）
   * 当 VAD 检测到说话时，可以从缓冲区提取说话前的音频，避免丢开头
   */
  readonly ring = new Int16Array(16000 * 3)
  /** 环形缓冲写入指针 */
  ringIndex = 0

  /** 是否正在运行 */
  get running() { return this._running }

  /**
   * 启动麦克风采集
   * - 调用 getUserMedia 获取权限
   * - 创建 AudioContext 和 ScriptProcessor
   * - 开始广播 PCM 帧到所有订阅者
   */
  async start(): Promise<void> {
    if (this._running) return
    if (!ACTX || !navigator.mediaDevices?.getUserMedia) throw new Error('不支持音频采集')

    // 获取麦克风权限并开始采集
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: { ideal: 1 },                     // 单声道
        echoCancellation: { ideal: true },                // 回声消除
        noiseSuppression: { ideal: true },                // 降噪
        autoGainControl: { ideal: true },                 // 自动增益
      },
    })
    this.stream = stream

    // 创建 Web Audio 处理管线
    const ctx = new ACTX()
    this.ctx = ctx
    const src = ctx.createMediaStreamSource(stream)
    const proc = ctx.createScriptProcessor(2048, 1, 1)   // 2048 样本/帧，单声道输入
    this.proc = proc

    // 注册音频处理回调（每帧约 46ms @ 44100Hz）
    const self = this
    proc.onaudioprocess = (ev: any) => {
      if (!self._running) return

      // 获取当前帧的 float32 音频数据
      const inp: Float32Array = ev.inputBuffer.getChannelData(0)

      // 计算能量峰值
      let peak = 0
      for (let i = 0; i < inp.length; i++) peak = Math.max(peak, Math.abs(inp[i] ?? 0))

      // float32 → int16 PCM，同时写入环形缓冲
      const pcm = new Int16Array(inp.length)
      for (let i = 0; i < inp.length; i++) {
        const s = Math.max(-1, Math.min(1, inp[i] ?? 0))  // 钳位
        const val = s < 0 ? s * 0x8000 : s * 0x7fff       // float → int16
        pcm[i] = val
        self.ring[self.ringIndex] = val                     // 写入环形缓冲
        self.ringIndex = (self.ringIndex + 1) % self.ring.length
      }

      // 构造 PCM 帧并广播给所有订阅者
      const frame: PcmFrame = { data: pcm, peak: Math.min(1, peak * 4), sampleRate: ctx.sampleRate }
      for (const sub of self.subs) try { sub(frame) } catch {}
    }

    // 连接音频节点：麦克风 → 处理器 → 输出（不产生声音）
    src.connect(proc)
    proc.connect(ctx.destination)
    if (ctx.state === 'suspended') await ctx.resume()
    this._running = true
  }

  /**
   * 停止麦克风采集（幂等，可多次安全调用）
   * - 断开并关闭所有音频节点
   * - 停止 MediaStream 所有轨道
   */
  stop(): void {
    if (!this._running) return
    this._running = false
    this.proc?.disconnect(); this.proc = null
    this.ctx?.close().catch(() => {}); this.ctx = null
    this.stream?.getTracks().forEach(t => t.stop()); this.stream = null
  }

  /**
   * 订阅 PCM 帧广播
   * @param sub 订阅者回调，每帧被调用一次
   * @returns unsubscribe 函数
   */
  subscribe(sub: PcmSubscriber): () => void {
    this.subs.add(sub)
    return () => { this.subs.delete(sub) }
  }
}
