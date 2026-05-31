/**
 * Orchestrator — 语音输入总调度器
 *
 * 职责：
 *   1. 持有 AudioHub / StateMachine / Session 三个核心模块
 *   2. 管理免提开关：开启→启动 AudioHub + VAD 检测，关闭→全部停止
 *   3. VAD 检测：监听 PCM 帧，检测到语音 → 创建 Session
 *   4. 广播 UIState 给 UI 层
 * 不依赖任何 UI 框架，纯业务逻辑。
 */

import { AudioHub } from './audio-hub'
import { StateMachine } from './state-machine'
import { Session } from './session'
import type { PcmFrame, UIStateListener, VoiceUIState } from './types'
import type { VoiceInputHost, VoiceInputSettings } from './types'

export class Orchestrator {
  /** 麦克风单例 */
  readonly hub = new AudioHub()
  /** 状态机 */
  readonly fsm = new StateMachine()
  /** 当前活跃的录音会话（同一时间只能有一个） */
  private session: Session | null = null
  /** 缓存的设置 */
  private settings: VoiceInputSettings | null = null
  /** UI 状态订阅者集合 */
  private uiListeners = new Set<UIStateListener>()
  /** VAD PCM 订阅的 unsubscribe 函数 */
  private unsubVAD: (() => void) | null = null
  /** 宿主接口 */
  private host: VoiceInputHost | null = null

  // ===== UI 状态缓存 =====
  private volume = 0
  private transcript = ''
  private message = ''

  // ===== VAD 检测状态 =====
  /** 连续检测到语音的帧数 */
  private consecutive = 0
  /** 上次触发录音的时间戳 */
  private lastTrigger = 0

  /**
   * 广播当前状态给所有 UI 订阅者
   */
  private emit(): void {
    const s: VoiceUIState = {
      state: this.fsm.state, volume: this.volume,
      transcript: this.transcript, message: this.message, settings: this.settings,
    }
    for (const l of this.uiListeners) try { l(s) } catch {}
  }

  /**
   * 订阅 UI 状态
   * @param fn 状态变更监听器
   * @returns unsubscribe 函数
   */
  onUIState(fn: UIStateListener): () => void {
    this.uiListeners.add(fn)
    return () => { this.uiListeners.delete(fn) }
  }

  /**
   * 初始化调度器
   * - 读取设置
   * - 监听设置变更
   * - 根据免提开关状态启动/关闭
   */
  async init(host: VoiceInputHost): Promise<void> {
    this.host = host
    this.settings = await host.config.getSettings()
    host.config.onSettingsChanged((s) => {
      this.settings = s
      this.syncHandsfree()
    })
    this.syncHandsfree()
  }

  /**
   * 根据免提设置同步开启/关闭
   */
  private syncHandsfree(): void {
    if (this.settings?.handsfree && this.settings?.enabled) {
      this.enableHandsfree().catch(() => {})
    } else {
      this.disableHandsfree()
    }
  }

  /**
   * 开启免提模式
   * - FSM → listening
   * - 启动 AudioHub（开始采集麦克风）
   * - 订阅 PCM 帧做 VAD 检测
   */
  private async enableHandsfree(): Promise<void> {
    if (!this.fsm.transition('listening')) return
    try {
      await this.hub.start()
    } catch {
      this.fsm.transition('stopped')
      this.message = '麦克风不可用'; this.emit(); return
    }

    this.unsubVAD = this.hub.subscribe((frame: PcmFrame) => {
      this.volume = frame.peak; this.emit()
      this.detectSpeech(frame)
    })
    this.message = ''; this.emit()
  }

  /**
   * 关闭免提模式
   * - 取消活跃 Session（如果有）
   * - 取消 VAD 订阅
   * - 停止 AudioHub
   * - FSM → stopped
   */
  private disableHandsfree(): void {
    this.cancelSession()
    this.unsubVAD?.(); this.unsubVAD = null
    this.hub.stop()
    this.volume = 0; this.consecutive = 0
    this.fsm.transition('stopped')
    this.message = ''; this.emit()
  }

  /**
   * VAD 语音活动检测
   * 基于能量阈值，连续检测到超过阈值的能量帧则触发录音
   */
  private detectSpeech(frame: PcmFrame): void {
    if (this.fsm.state !== 'listening') return
    const now = performance.now()
    if (frame.peak >= 0.02 && (now - this.lastTrigger) > 2000) {
      this.consecutive++
      if (this.consecutive >= 1) {
        this.consecutive = 0; this.lastTrigger = now
        this.startSession()
      }
    } else {
      this.consecutive = 0
    }
  }

  /**
   * 创建并启动新的录音会话
   * - FSM → recording
   * - 创建 Session 实例
   * - Session 内部订阅 PCM 帧进行 ASR 转写
   */
  private startSession(): void {
    if (this.session) { this.session.cancel(); this.session = null }
    if (!this.fsm.transition('recording')) return
    if (!this.settings || !this.host) return

    this.transcript = ''; this.message = '正在监听...'; this.emit()

    const session = new Session(this.hub, this.settings, {
      /** 实时音量回调 */
      onVolume: (p) => { this.volume = p; this.emit() },
      /** 实时转写文本回调 */
      onTranscript: (t) => { this.transcript = t; this.emit() },
      /** 元信息回调（ASR 连接状态等） */
      onMetadata: (m) => { this.message = m; this.emit() },
      /** 录音完成回调 */
      onComplete: (result) => {
        this.session = null
        this.message = result.commitMessage; this.emit()

        // 自动发送到 AI 会话
        if (result.text && this.settings?.autoSendEnabled) {
          this.host?.sendMessage?.(result.text)
        }

        // 回到 stopped，2 秒后如果免提还开着则返回 listening
        this.fsm.transition('stopped'); this.emit()
        setTimeout(() => {
          if (this.settings?.handsfree) {
            this.volume = 0; this.transcript = ''; this.message = ''
            this.fsm.transition('listening'); this.emit()
          }
        }, 2000)
      },
      /** 错误回调 */
      onError: (m) => {
        this.session = null; this.fsm.transition('error')
        this.message = m; this.emit()
        setTimeout(() => {
          this.fsm.transition('stopped')
          if (this.settings?.handsfree) this.fsm.transition('listening')
          this.emit()
        }, 2000)
      },
    }, (text) => this.host!.commitText(text))

    this.session = session
    session.start().catch(() => {})
  }

  /**
   * 取消当前录音会话（不等待结果）
   */
  private cancelSession(): void {
    if (this.session) { this.session.cancel(); this.session = null }
  }

  /**
   * 手动停止录音（快捷键触发时调用）
   */
  async stopRecording(): Promise<void> {
    if (this.fsm.state !== 'recording') return
    const text = await this.session?.stop().catch(() => '') ?? ''
    this.transcript = text
  }

  /**
   * 销毁调度器（释放所有资源）
   */
  destroy(): void {
    this.disableHandsfree()
  }
}
