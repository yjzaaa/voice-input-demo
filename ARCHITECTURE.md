# 免提语音输入模块 — 独立架构设计

> 纯 TypeScript，零框架依赖。双引擎（Web Speech / 火山引擎豆包）。

---

## 一、整体架构图

```mermaid
flowchart TB
    subgraph Host["宿主 App (VoiceInputHost)"]
        HostConfig[config.getSettings]
        HostCommit[commitText]
        HostSend[sendMessage]
    end

    subgraph Core["语音核心模块"]
        HUB[AudioHub<br/>单麦克风广播器]
        FSM[StateMachine<br/>有限状态机]
        ORCH[Orchestrator<br/>总调度器]
        SES[Session<br/>录音会话]
    end

    subgraph Engine["ASR 引擎"]
        WS[WebSpeech<br/>浏览器内置]
        DB[Doubao<br/>火山引擎豆包]
    end

    subgraph UI["内置 UI (mountVoiceInputUI)"]
        Bars[音量柱<br/>5 根动态柱]
        Card[录音卡片<br/>转写+状态]
    end

    HostConfig --> ORCH
    ORCH --> FSM
    ORCH --> HUB
    HUB --> SES
    SES --> WS
    SES --> DB
    SES --> HostCommit
    SES --> HostSend
    ORCH --> UI
```

---

## 二、数据流转时序

```mermaid
sequenceDiagram
    participant Host as 宿主 App
    participant UI as mountVoiceInputUI
    participant Orch as Orchestrator
    participant Hub as AudioHub
    participant SM as StateMachine
    participant Ses as Session
    participant ASR as ASR Engine
    participant App as AI 会话

    Host->>Orch: init(host)
    Orch->>SM: transition('listening')
    Orch->>Hub: start()
    Hub->>Orch: PCM 帧 (peak)
    Orch->>UI: onVolume(peak)
    UI->>UI: 更新音量柱

    Note over Hub,Orch: VAD 检测到说话
    Orch->>SM: transition('recording')
    Orch->>Ses: new Session(hub, settings)
    Ses->>Hub: subscribe(PCM)
    Ses->>ASR: start()

    loop 实时转写
        Hub->>Ses: PCM 帧
        Ses->>ASR: 音频数据
        ASR->>Ses: 转写文本
        Ses->>Orch: onTranscript(text)
        Orch->>UI: 更新卡片文字
    end

    Note over Ses: 静音超时 1.8s
    Ses->>Ses: stop()
    ASR-->>Ses: 最终文本
    Ses->>Ses: commitText(text)
    Host-->>Ses: commit 结果

    alt auto-send
        Ses->>Orch: onComplete(text)
        Orch->>Host: sendMessage(text)
        Host->>App: 发送消息
    end

    Orch->>SM: transition('stopped')
    Orch->>UI: 卡片消失
    Note over Orch,UI: 2 秒后免提仍开启
    Orch->>SM: transition('listening')
    Orch->>UI: 音量柱重新出现
```

---

## 三、有限状态机

```mermaid
stateDiagram-v2
    [*] --> stopped
    stopped --> listening : 开启免提
    listening --> stopped : 关闭免提
    listening --> recording : VAD 检测到说话
    recording --> processing : 静音超时 / 手动停止
    recording --> error : ASR 异常
    recording --> stopped : 紧急停止
    processing --> completed : commit 成功
    processing --> error : commit 失败
    processing --> stopped : 紧急停止
    completed --> stopped : 2s 自动返回
    error --> stopped : 2s 自动返回
```

---

## 四、核心类关系

```mermaid
classDiagram
    class AudioHub {
        +ring: Int16Array
        +start() Promise~void~
        +stop() void
        +subscribe(fn) () => void
    }

    class StateMachine {
        +state: PanelState
        +transition(to) boolean
        +onChange(fn) () => void
    }

    class Session {
        +start() Promise~void~
        +stop() Promise~string~
        +cancel() Promise~void~
        +dispose() void
    }

    class Orchestrator {
        +hub: AudioHub
        +fsm: StateMachine
        +onUIState(fn) () => void
        +init(host) Promise~void~
        +stopRecording() Promise~void~
        +destroy() void
    }

    class VoiceInputHost {
        +config: VoiceInputConfig
        +commitText(text) Promise~Result~
        +sendMessage(text) Promise~void~
    }

    Orchestrator *-- AudioHub
    Orchestrator *-- StateMachine
    Orchestrator o-- Session
    Orchestrator --> VoiceInputHost
    Session --> AudioHub
```

---

## 五、核心文件 & 职责

### 独立库 (voice-input-pure)

```
src/
├── index.ts          # 入口 + mountVoiceInputUI（内置 DOM UI）
├── types.ts          # 所有类型 + FSM 转换表
├── audio-hub.ts      # 麦克风单例广播器
├── state-machine.ts  # 有限状态机
├── session.ts        # 录制会话（WebSpeech / Doubao 双引擎）
├── orchestrator.ts   # 总调度器
└── doubao-utils.ts   # 豆包 ASR PCM 编码
```

### Proma 集成版 (voice-dictation/)

```
voice-dictation/
├── arch/               # OO 架构核心（同 voice-input-pure）
│   ├── AudioHub.ts
│   ├── StateMachine.ts
│   ├── Session.ts
│   ├── Orchestrator.ts
│   └── types.ts
├── VoiceFloatingPanel.tsx  # React Portal UI 组件
├── asr-types.ts            # ASRProvider 接口
├── asr-factory.ts          # 工厂函数
├── doubao-provider.ts      # 豆包 ASR 实现（IPC 版）
├── webspeech-provider.ts   # Web Speech API 实现
├── voice-auto-send.ts      # 自动发送判断
├── voice-audio-utils.ts    # PCM 工具函数
└── voice-transcript-merge.ts
```

## 六、ASR Provider 接口

```typescript
interface ASRCallbacks {
  onTranscript: (text: string) => void
  onState: (state: string, message?: string) => void
  onVolume?: (peak: number) => void
  onEnd?: (text: string) => void
  onError?: (message: string) => void
}

interface ASRProvider {
  start(callbacks: ASRCallbacks): Promise<void>
  stop(): Promise<string>
  cancel(): Promise<void>
  dispose(): void
}
```

## 七、关键设计决策

| 决策 | 理由 |
|------|-------|
| **单 getUserMedia** | 检测器+ASR 共享音频流，消除双流断连 |
| **Portal to body** | 避开 React 树 overflow/transform/z-index 限制 |
| **VAD 与 ASR 分离** | 检测器只做能量检波，不依赖 ASR 引擎 |
| **StateMachine 严格守卫** | 防止非法状态跳转导致的竞态 bug |
| **3s 环形缓冲** | 保留说话前音频，ASR 就绪后补发，不丢开头 |
| **FSM 紧急停止路径** | 允许 recording/processing → stopped |
| **Session 自包含** | 不跨轮泄漏状态，防重复 complete 守卫 |
| **AudioHub.stop 幂等** | 多次调用安全 |

## 八、宿主 App IPC 清单（Proma 版）

```
electronAPI:
  getVoiceDictationSettings()
  checkMicrophonePermission()
  requestMicrophonePermission()
  storeHandsfreeBuffer(buf)
  getHandsfreeBuffer(): ArrayBuffer
  startVoiceDictation(sessionId)
  sendVoiceDictationAudio(sessionId, data)
  stopVoiceDictation(sessionId)
  cancelVoiceDictation(sessionId)
  commitVoiceDictation(text): { message }
  onVoiceDictationTranscript(cb)
  onVoiceDictationState(cb)
  onVoiceDictationToggleStop(cb)
```

使用 WebSpeech Provider 时仅需 `getSettings` + `commit` 两个 IPC。

## 九、宿主边界（VoiceInputHost）

应用只需实现 4 个方法即可接入：

```
├── config.getSettings()       → 提供配置
├── config.onSettingsChanged() → 监听配置变更
├── commitText(text)           → 写入/粘贴
└── sendMessage(text)          → 发送到 AI 会话（可选）
```
