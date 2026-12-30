import type { DictationCaptureChunk } from '../../platform/audio-capture/dictation-capture-contract'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import { MAX_HELD_AUDIO_BYTES, type MobileDictationHeldAudio } from './mobile-dictation-held-audio'

// Everything one dictation heard, from the tap, whichever engine hears it: replayed to the computer when the phone fails, and kept after a failure for Retry.
export class MobileDictationRecording {
  private chunks: DictationCaptureChunk[] = []
  private keptBytes = 0
  private incomplete = false
  private originalHost: RpcClient | null = null

  keep(chunk: DictationCaptureChunk): void {
    if (this.incomplete) {
      return
    }
    // Past the cap, or with audio the page dropped, a replay would lose speech (and the send refuses it), so keep nothing and say it is incomplete.
    if (chunk.droppedBytes > 0 || this.keptBytes + chunk.data.byteLength > MAX_HELD_AUDIO_BYTES) {
      this.chunks = []
      this.keptBytes = 0
      this.incomplete = true
      return
    }
    this.chunks.push(chunk)
    this.keptBytes += chunk.data.byteLength
  }

  // False once speech was lost; the recording no longer covers the whole dictation.
  get complete(): boolean {
    return !this.incomplete
  }

  get bytes(): number {
    return this.keptBytes
  }

  rememberHost(client: RpcClient): void {
    this.originalHost = client
  }

  canResumeOn(client: RpcClient): boolean {
    return this.originalHost === client && this.complete && this.bytes > 0
  }

  // Queue a copy for sending; the recording itself stays, so a failed replay can be retried.
  replayInto(held: MobileDictationHeldAudio): void {
    this.originalHost = null
    held.clear()
    for (const chunk of this.chunks) {
      held.hold(chunk)
    }
  }

  clear(): void {
    this.chunks = []
    this.keptBytes = 0
    this.incomplete = false
    this.originalHost = null
  }
}
