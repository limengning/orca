import { audio } from '@kit.AudioKit'
import { abilityAccessCtrl, common } from '@kit.AbilityKit'
import { window } from '@kit.ArkUI'
import { util } from '@kit.ArkTS'

const RING_CAPACITY = 160000

interface AudioStartParams {
  sampleRate: number
}

interface AudioReadParams {
  maxBytes: number
}

export class AudioCapture {
  private readonly pending: Uint8Array = new Uint8Array(RING_CAPACITY)
  private count: number = 0
  private dropped: number = 0
  private interrupted: boolean = false
  private capturer?: audio.AudioCapturer
  private display?: window.Window
  private queue: Promise<void> = Promise.resolve()
  private generation: number = 0
  private rate: audio.AudioSamplingRate = audio.AudioSamplingRate.SAMPLE_RATE_16000

  private enqueue(action: () => Promise<string>): Promise<string> {
    const result = this.queue.then(action)
    this.queue = result.then(() => {}, () => {})
    return result
  }

  start(context: common.UIAbilityContext, display: window.Window | undefined, paramsJson: string): Promise<string> {
    const params = JSON.parse(paramsJson) as AudioStartParams
    const generation = ++this.generation
    return this.enqueue(async () => {
      await this.close()
      this.rate = this.mapRate(params.sampleRate)
      if (generation !== this.generation) {
        return this.startResult(false, 'undetermined')
      }
      try {
        const manager = abilityAccessCtrl.createAtManager()
        const result = await manager.requestPermissionsFromUser(context, ['ohos.permission.MICROPHONE'])
        if (result.authResults[0] !== 0) {
          return this.startResult(false, 'denied')
        }
      } catch {
        return this.startResult(false, 'denied')
      }
      if (generation !== this.generation) {
        return this.startResult(false, 'granted')
      }
      return this.open(display, generation)
    })
  }

  private async open(display: window.Window | undefined, generation: number): Promise<string> {
    const options: audio.AudioCapturerOptions = {
      streamInfo: {
        samplingRate: this.rate,
        channels: audio.AudioChannel.CHANNEL_1,
        sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
        encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW
      },
      capturerInfo: { source: audio.SourceType.SOURCE_TYPE_MIC, capturerFlags: 0 }
    }
    try {
      const capturer = await audio.createAudioCapturer(options)
      this.capturer = capturer
      this.count = 0
      this.dropped = 0
      this.interrupted = false
      capturer.on('stateChange', (state: audio.AudioState) => {
        if (this.capturer === capturer && (state === audio.AudioState.STATE_STOPPED ||
          state === audio.AudioState.STATE_PAUSED || state === audio.AudioState.STATE_RELEASED)) {
          this.interrupted = true
        }
      })
      capturer.on('readData', (buffer: ArrayBuffer) => {
        if (this.capturer !== capturer || this.interrupted) {
          return
        }
        if (this.count + buffer.byteLength > RING_CAPACITY) {
          this.dropped += buffer.byteLength
          return
        }
        this.pending.set(new Uint8Array(buffer), this.count)
        this.count += buffer.byteLength
      })
      capturer.on('audioInterrupt', (event: audio.InterruptEvent) => {
        if (this.capturer === capturer && (event.hintType === audio.InterruptHint.INTERRUPT_HINT_PAUSE ||
          event.hintType === audio.InterruptHint.INTERRUPT_HINT_STOP)) {
          this.interrupted = true
        }
      })
      if (generation === this.generation) {
        await capturer.start()
      }
      if (generation !== this.generation || capturer.state !== audio.AudioState.STATE_RUNNING) {
        await this.close()
        return this.startResult(false, 'granted')
      }
      if (display) {
        this.display = display
        await display.setWindowKeepScreenOn(true).catch(() => {})
      }
      return this.startResult(generation === this.generation, 'granted')
    } catch {
      await this.close()
      return this.startResult(false, 'granted')
    }
  }

  async read(paramsJson: string): Promise<string> {
    if (!this.capturer) {
      return JSON.stringify({ error: 'native_audio_not_capturing' })
    }
    const params = JSON.parse(paramsJson) as AudioReadParams
    const dropped = this.dropped
    this.dropped = 0
    const running = this.capturer.state === audio.AudioState.STATE_RUNNING && !this.interrupted
    return JSON.stringify({
      base64: this.drain(params.maxBytes),
      droppedBytes: dropped,
      recording: running,
      interruption: running ? null : 'began'
    })
  }

  stop(): Promise<string> {
    this.generation += 1
    return this.enqueue(async () => {
      const stopped = this.capturer !== undefined
      const base64 = stopped ? this.drain(RING_CAPACITY) : ''
      const dropped = stopped ? this.dropped : 0
      await this.close()
      return JSON.stringify({ stopped: stopped, base64: base64, droppedBytes: dropped })
    })
  }

  private async close(): Promise<void> {
    const capturer = this.capturer
    this.capturer = undefined
    if (this.display) {
      await this.display.setWindowKeepScreenOn(false).catch(() => {})
      this.display = undefined
    }
    if (capturer) {
      if (capturer.state === audio.AudioState.STATE_RUNNING) {
        await capturer.stop().catch(() => {})
      }
      await capturer.release().catch(() => {})
      this.pending.fill(0)
    }
  }

  dispose(): void {
    this.generation += 1
    this.enqueue(async () => {
      await this.close()
      return ''
    }).catch(() => {})
  }

  private startResult(started: boolean, permission: string): string {
    return JSON.stringify({ started: started, sampleRate: this.rate, permission: permission })
  }

  private mapRate(requested: number): audio.AudioSamplingRate {
    if (requested === 8000) {
      return audio.AudioSamplingRate.SAMPLE_RATE_8000
    }
    if (requested === 24000) {
      return audio.AudioSamplingRate.SAMPLE_RATE_24000
    }
    if (requested === 32000) {
      return audio.AudioSamplingRate.SAMPLE_RATE_32000
    }
    if (requested === 48000) {
      return audio.AudioSamplingRate.SAMPLE_RATE_48000
    }
    return audio.AudioSamplingRate.SAMPLE_RATE_16000
  }

  private drain(maxBytes: number): string {
    const take = Math.min(maxBytes, this.count)
    if (take === 0) {
      return ''
    }
    const base64 = new util.Base64Helper().encodeToStringSync(this.pending.subarray(0, take))
    this.pending.copyWithin(0, take, this.count)
    this.count -= take
    return base64
  }
}
