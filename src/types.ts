/**
 * VoiceInput — 核心类型 & FSM 转换表
 *
 * 定义整个语音输入模块的所有数据结构和接口。
 * 宿主 App 通过实现 VoiceInputHost 来接入。
 */

// ===== 设置 =====

/** 语音输入设置 */
export interface VoiceInputSettings {
  /** 是否启用语音输入 */
  enabled: boolean
  /** ASR 引擎: 'webspeech'（浏览器内置，零成本）| 'doubao'（火山引擎豆包） */
  engine: 'webspeech' | 'doubao'
  /** 免提模式: 开启后常驻麦克风，检测到人声自动开始录音 */
  handsfree: boolean
  /** 静音超时（毫秒）: 超过此时长不说话则自动停止录音，0 表示禁用自动停止 */
  vadStopTimeoutMs: number
  /** 最短录音时长（毫秒）: 录音时长低于此值不会触发自动停止 */
  vadMinRecordMs: number
  /** 识别完成后是否自动发送到 AI 会话 */
  autoSendEnabled: boolean
}

/** 豆包 ASR 凭证 */
export interface DoubaoCredentials {
  /** 火山引擎 APP ID */
  appId: string
  /** 火山引擎 Access Token */
  accessToken: string
  /** 豆包语音识别模型 Resource ID */
  resourceId: string
  /** WebSocket 端点（可选，默认使用火山引擎官方端点） */
  endpoint?: string
}

/** 设置存储接口 —— 宿主 App 需要实现此接口来提供设置 */
export interface VoiceInputConfig {
  /** 读取当前设置 */
  getSettings(): Promise<VoiceInputSettings> | VoiceInputSettings
  /** 订阅设置变更回调，返回 unsubscribe 函数 */
  onSettingsChanged(cb: (s: VoiceInputSettings) => void): () => void
  /** 豆包 ASR 凭证（engine='doubao' 时必填） */
  doubao?: DoubaoCredentials
}

/** 宿主 App 需要实现的接口 —— 定义语音模块与宿主之间的边界 */
export interface VoiceInputHost {
  /** 设置存储 */
  config: VoiceInputConfig
  /** 提交识别文本（粘贴到当前光标/写入输入框/存剪贴板） */
  commitText(text: string): Promise<{ mode: string; message: string }>
  /** 发送消息到 AI 会话（可选，用于 autoSend 功能） */
  sendMessage?(text: string): Promise<void>
  /** 检查麦克风权限（可选） */
  checkPermission?(): Promise<{ status: string }>
  /** 请求麦克风权限（可选） */
  requestPermission?(): Promise<{ status: string }>
  /** 日志输出（可选） */
  log?(level: string, msg: string, ...args: unknown[]): void
}

// ===== AudioHub 帧 =====

/** PCM 音频帧 —— AudioHub 广播给所有订阅者的数据结构 */
export interface PcmFrame {
  /** 16-bit 单声道 PCM 数据（Int16Array） */
  data: Int16Array
  /** 当前帧的能量峰值（范围 0~1） */
  peak: number
  /** 音频采样率（如 44100、48000） */
  sampleRate: number
}

/** PCM 帧订阅者类型 */
export type PcmSubscriber = (frame: PcmFrame) => void

// ===== FSM =====

/**
 * 语音面板有限状态机状态
 *
 * 状态流转:
 *   stopped → listening → recording → processing → completed → stopped
 *   stopped → listening ↔ stopped（免提开关）
 *   recording/processing → stopped（紧急停止，如关闭免提）
 */
export type PanelState =
  | 'stopped'     // 完全停止（免提关闭，麦克风未占用）
  | 'listening'   // 免提开启，VAD 常驻监听麦克风
  | 'recording'   // 检测到人声，正在录音+语音识别
  | 'processing'  // 录音结束，正在提交文本（commit）
  | 'completed'   // 提交完成，展示结果
  | 'error'       // 出错

/** 合法状态转换表 —— FSM 严格按此表守卫每个转换 */
export const VALID_TRANSITIONS: Record<PanelState, PanelState[]> = {
  stopped:    ['listening'],
  listening:  ['recording', 'stopped'],
  recording:  ['processing', 'error', 'stopped'],  // stopped 允许紧急停止
  processing: ['completed', 'error', 'stopped'],
  completed:  ['stopped'],
  error:      ['stopped'],
}

// ===== Session =====

/** 一次录音会话的结果 */
export interface SessionResult {
  /** 最终识别文本 */
  text: string
  /** commit 操作的返回消息 */
  commitMessage: string
}

/** 会话回调 —— Session 通过此接口通知 Orchestrator 状态变更 */
export interface SessionCallbacks {
  /** 音量变化回调 */
  onVolume: (peak: number) => void
  /** 实时转写文本回调 */
  onTranscript: (text: string) => void
  /** 元信息回调（如 ASR 连接状态消息） */
  onMetadata: (msg: string) => void
  /** 录音完成回调 */
  onComplete: (result: SessionResult) => void
  /** 错误回调 */
  onError: (msg: string) => void
}

// ===== UI 状态 =====

/** Orchestrator 广播给 UI 层的完整状态 */
export interface VoiceUIState {
  /** 当前 FSM 状态 */
  state: PanelState
  /** 当前音量峰值（0~1） */
  volume: number
  /** 转写文本 */
  transcript: string
  /** 消息文本（连接状态、结果等） */
  message: string
  /** 当前设置（可能为 null） */
  settings: VoiceInputSettings | null
}

/** UI 状态订阅者 */
export type UIStateListener = (s: VoiceUIState) => void
