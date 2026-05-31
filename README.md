# VoiceInput — 免提语音输入模块

纯 TypeScript，零框架/平台依赖。可在任何现代浏览器中运行。

## 快速开始

```typescript
import { mountVoiceInputUI, VoiceInputHost } from 'voice-input'

const host: VoiceInputHost = {
  config: {
    getSettings: async () => ({
      enabled: true,
      engine: 'webspeech',
      handsfree: true,
      vadStopTimeoutMs: 1800,
      vadMinRecordMs: 500,
      autoSendEnabled: true,
    }),
    onSettingsChanged: (cb) => {
      window.addEventListener('voice-settings-changed', () => {
        host.config.getSettings().then(cb)
      })
      return () => window.removeEventListener('voice-settings-changed', () => {})
    },
  },

  commitText: async (text) => {
    // 写入输入框 / 粘贴到光标 / 存剪贴板
    console.log('识别结果:', text)
    return { mode: 'input', message: '已写入输入框' }
  },

  sendMessage: async (text) => {
    // 发送到 AI 会话（可选）
  },

  checkPermission: async () => ({ status: 'granted' }),
  log: (level, ...args) => console[level](...args),
}

const { controller, unmount } = mountVoiceInputUI(host)
```

## 架构

```
VADetector ──→ VoiceInputController ──→ host.commitText()
                    │                        host.sendMessage()
                    ↓
              ASRProvider
              ├── WebSpeechProvider
              └── DoubaoProvider
```

- **VADetector**: 纯 Web Audio API 能量检波 + 环形缓冲
- **ASRProvider**: 接口抽象，可切换实现
- **VoiceInputController**: 编排检测器 + ASR + 输出
- **mountVoiceInputUI**: 挂载 DOM UI（bars + card）

## 宿主 API

| 方法 | 说明 |
| --- | --- |
| `config.getSettings()` | 读取 `VoiceInputSettings` |
| `config.onSettingsChanged(cb)` | 订阅设置变更 |
| `config.doubao` | 仅 Doubao 引擎需要 |
| `commitText(text)` | 写入/粘贴文本 |
| `sendMessage(text)` | 发送到 AI 会话(可选) |
| `checkPermission()` | 检查/请求权限(可选) |
| `log(level, ...args)` | 日志(可选) |
