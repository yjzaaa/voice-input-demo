# VoiceInput — 免提语音输入模块

纯 TypeScript，零框架依赖。OO 架构，经验证（Proma / leave-approval-agent）。

## 架构

```
┌──────────┐    ┌──────────────┐    ┌─────────┐
│ AudioHub  │    │ Orchestrator │    │ Session │
│ (单例麦克风)│───►│ (总调度器)    │───►│ (录制会话)│
│          │    │              │    │         │
│  PCM 帧   │    │  FSM 守卫     │    │ ASR引擎  │
│  广播器    │    │  VAD 检测     │    │ commit  │
└──────────┘    └──────────────┘    └─────────┘
```

| 模块 | 职责 | 关键决策 |
|------|------|----------|
| **AudioHub** | 单 getUserMedia + 订阅者模式 | 全局唯一，VAD/ASR 共用流 |
| **StateMachine** | 有限状态机，严禁非法跳转 | `recording→stopped` 等紧急路径 |
| **Session** | 一次录音的完整生命周期 | 自包含，不跨轮泄漏 |
| **Orchestrator** | 持有一切，管理免提/状态广播 | 唯一对外接口 |

## 快速开始

```typescript
import { mountVoiceInputUI } from 'voice-input'

const { orchestrator, unmount } = mountVoiceInputUI({
  config: {
    getSettings: async () => ({
      enabled: true, engine: 'webspeech', handsfree: true,
      vadStopTimeoutMs: 1800, vadMinRecordMs: 500, autoSendEnabled: true,
    }),
    onSettingsChanged: (cb) => {
      window.addEventListener('vm:voice-settings', () => { host.config.getSettings().then(cb) })
      return () => window.removeEventListener('vm:voice-settings', () => {})
    },
  },
  commitText: async (text) => {
    // 写入输入框 / 剪贴板
    document.querySelector('input')!.value = text
    return { mode: 'input', message: '已写入' }
  },
  sendMessage: async (text) => {
    // 发送到 AI 会话
    console.log('发送:', text)
  },
})
```

## 文件

```
src/
├── index.ts          # 入口 + mountVoiceInputUI（内置 DOM UI）
├── types.ts          # 所有类型 + FSM 转换表
├── audio-hub.ts      # 麦克风单例广播器
├── state-machine.ts  # 有限状态机
├── session.ts        # 录制会话
├── orchestrator.ts   # 总调度器
└── doubao-utils.ts   # 豆包 ASR PCM 编码
```
