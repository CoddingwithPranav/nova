package expo.modules.audioroute

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Nova's voice: PCM16 mono chunks from the on-device synthesiser, played back
 * to back at each chunk's own rate (Piper 22.05 kHz, Kokoro 24 kHz).
 *
 * USAGE_VOICE_COMMUNICATION so the sound follows the communication device —
 * into the headset the operator is talking through, not the phone's speaker.
 * A reply arrives a sentence at a time; chunks go into one stream with no gap,
 * because a seam between sentences is audible.
 *
 * `flush` drops everything, including what the track already holds: Stop must
 * be instant, not the end of the sentence she was in.
 */
class Player(
  private val onSpeaking: (Boolean) -> Unit,
  /** Voice mode follows the call route; a Settings preview plays as media, on the speaker. */
  private val usage: Int = AudioAttributes.USAGE_VOICE_COMMUNICATION,
) {
  private val queue = LinkedBlockingQueue<Chunk>()
  private var track: AudioTrack? = null
  private var trackRate = 0
  private var writer: Thread? = null
  private var framesWritten = 0L

  @Volatile private var running = false
  @Volatile private var speaking = false
  /**
   * Set while the phone's own synthesiser still has sentences to make. Kokoro
   * can leave a gap between sentences while it writes the next; without this
   * the gap read as "done speaking", the microphone reopened, and her own
   * next sentence was heard as the operator.
   */
  @Volatile private var held = false

  private class Chunk(val rate: Int, val bytes: ByteArray)

  fun start() {
    if (running) return
    running = true
    writer = Thread({ loop() }, "nova-playback").also { it.start() }
  }

  /** Audio at its own rate — Kokoro makes 24 kHz, Piper 22.05. */
  fun write(bytes: ByteArray, sampleRate: Int) {
    if (bytes.isNotEmpty()) queue.offer(Chunk(sampleRate, bytes))
  }

  fun hold(value: Boolean) {
    held = value
    if (value) setSpeaking(true)
  }

  fun flush() {
    held = false
    queue.clear()
    synchronized(this) {
      track?.let {
        runCatching {
          it.pause()
          it.flush()
          it.play()
        }
        // The head position is not promised to rewind on a flush: count what
        // is written from wherever it now stands.
        framesWritten = it.playbackHeadPosition.toLong() and 0xFFFFFFFFL
      }
    }
    setSpeaking(false)
  }

  fun stop() {
    running = false
    queue.clear()
    writer?.interrupt()
    writer?.join(500)
    writer = null
    synchronized(this) {
      track?.let {
        runCatching { it.stop() }
        it.release()
      }
      track = null
      trackRate = 0
    }
    setSpeaking(false)
  }

  private fun loop() {
    while (running) {
      val chunk = try {
        queue.poll(40, TimeUnit.MILLISECONDS)
      } catch (_: InterruptedException) {
        return
      }
      if (chunk == null) {
        if (speaking && !held && drained()) setSpeaking(false)
        continue
      }
      setSpeaking(true)
      // A new rate means a new track; let the old one finish its sentence
      // first, or replacing it cuts the last word off.
      while (running && track != null && trackRate != chunk.rate && !drained()) {
        try {
          Thread.sleep(20)
        } catch (_: InterruptedException) {
          return
        }
      }
      val target = synchronized(this) { ensureTrack(chunk.rate) } ?: continue
      var offset = 0
      while (running && offset < chunk.bytes.size) {
        val wrote = target.write(chunk.bytes, offset, chunk.bytes.size - offset)
        if (wrote <= 0) break
        offset += wrote
      }
      synchronized(this) { framesWritten += offset / 2 }
    }
  }

  /** Every frame handed over has actually left the speaker. */
  private fun drained(): Boolean = synchronized(this) {
    val current = track ?: return true
    val head = current.playbackHeadPosition.toLong() and 0xFFFFFFFFL
    head >= framesWritten
  }

  private fun ensureTrack(sampleRate: Int): AudioTrack? {
    if (track != null && trackRate == sampleRate) return track
    track?.let {
      runCatching { it.stop() }
      it.release()
    }
    val format = AudioFormat.Builder()
      .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
      .setSampleRate(sampleRate)
      .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
      .build()
    val attributes = AudioAttributes.Builder()
      .setUsage(usage)
      .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
      .build()
    val minimum = AudioTrack.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
    val created = AudioTrack.Builder()
      .setAudioAttributes(attributes)
      .setAudioFormat(format)
      .setBufferSizeInBytes(maxOf(minimum, sampleRate / 5 * 2))
      .setTransferMode(AudioTrack.MODE_STREAM)
      .build()
    created.play()
    track = created
    trackRate = sampleRate
    framesWritten = 0
    return created
  }

  private fun setSpeaking(value: Boolean) {
    if (speaking == value) return
    speaking = value
    onSpeaking(value)
  }
}
