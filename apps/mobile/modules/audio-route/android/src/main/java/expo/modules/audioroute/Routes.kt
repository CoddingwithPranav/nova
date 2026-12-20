package expo.modules.audioroute

import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper

/**
 * Where Nova's voice goes and where the operator's comes from.
 *
 * A call-style route, not a media one: a Bluetooth headset's microphone only
 * exists on its hands-free (SCO / LE audio) link, which Android opens for the
 * *communication* device. So voice runs in MODE_IN_COMMUNICATION, capture uses
 * VOICE_COMMUNICATION and playback USAGE_VOICE_COMMUNICATION, and choosing a
 * route is `setCommunicationDevice` (Android 12+) or the SCO switch before it.
 */
class Routes(private val context: Context, private val onChanged: () -> Unit) {
  private val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  private val main = Handler(Looper.getMainLooper())
  private var previousMode = AudioManager.MODE_NORMAL
  private var active = false

  private val callback = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) = onChanged()
    override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) = onChanged()
  }

  fun watch() {
    audio.registerAudioDeviceCallback(callback, main)
  }

  fun unwatch() {
    audio.unregisterAudioDeviceCallback(callback)
  }

  /** Enter call mode for the length of a voice session. */
  fun begin() {
    if (active) return
    active = true
    previousMode = audio.mode
    audio.mode = AudioManager.MODE_IN_COMMUNICATION
  }

  /** Give the phone back its routing exactly as it was. */
  fun end() {
    if (!active) return
    active = false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      audio.clearCommunicationDevice()
    } else {
      @Suppress("DEPRECATION")
      audio.stopBluetoothSco()
      @Suppress("DEPRECATION")
      audio.isBluetoothScoOn = false
      @Suppress("DEPRECATION")
      audio.isSpeakerphoneOn = false
    }
    audio.mode = previousMode
  }

  fun list(): List<Map<String, Any>> {
    val current = currentId()
    return candidates()
      .distinctBy { idOf(it) }
      .map { device ->
        mapOf(
          "id" to idOf(device),
          "name" to nameOf(device),
          "kind" to kindOf(device.type),
          "active" to (idOf(device) == current),
        )
      }
  }

  /** Route to one device, or back to Android's own choice when [id] is null. */
  fun select(id: String?): Boolean {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      if (id == null) {
        audio.clearCommunicationDevice()
        return true
      }
      val device = audio.availableCommunicationDevices.firstOrNull { idOf(it) == id } ?: return false
      return audio.setCommunicationDevice(device)
    }

    // Before Android 12 there is no device to name, only three switches.
    val device = candidates().firstOrNull { idOf(it) == id }
    val kind = device?.let { kindOf(it.type) }
    @Suppress("DEPRECATION")
    run {
      if (kind == "bluetooth") {
        audio.isSpeakerphoneOn = false
        audio.startBluetoothSco()
        audio.isBluetoothScoOn = true
      } else {
        audio.stopBluetoothSco()
        audio.isBluetoothScoOn = false
        audio.isSpeakerphoneOn = kind == "speaker"
      }
    }
    return id == null || device != null
  }

  private fun candidates(): List<AudioDeviceInfo> =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      audio.availableCommunicationDevices
    } else {
      audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).filter { kindOf(it.type) != "other" }
    }

  private fun currentId(): String? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      audio.communicationDevice?.let { idOf(it) }
    } else {
      @Suppress("DEPRECATION")
      when {
        audio.isBluetoothScoOn -> candidates().firstOrNull { kindOf(it.type) == "bluetooth" }?.let { idOf(it) }
        audio.isSpeakerphoneOn -> candidates().firstOrNull { kindOf(it.type) == "speaker" }?.let { idOf(it) }
        else -> null
      }
    }

  /**
   * Stable across the headset reconnecting: Android hands out a new numeric id
   * each time, so the id is the kind plus the address (or name) instead.
   */
  private fun idOf(device: AudioDeviceInfo): String {
    val address = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) device.address else ""
    val stable = address.ifEmpty { device.productName?.toString() ?: device.id.toString() }
    return "${kindOf(device.type)}:$stable"
  }

  private fun nameOf(device: AudioDeviceInfo): String =
    when (kindOf(device.type)) {
      "speaker" -> "Phone speaker"
      "earpiece" -> "Phone earpiece"
      else -> device.productName?.toString()?.ifBlank { null } ?: "Headset"
    }

  private fun kindOf(type: Int): String =
    when (type) {
      AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
      AudioDeviceInfo.TYPE_BLE_HEADSET,
      AudioDeviceInfo.TYPE_BLE_SPEAKER,
      AudioDeviceInfo.TYPE_HEARING_AID -> "bluetooth"
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
      AudioDeviceInfo.TYPE_USB_HEADSET -> "wired"
      AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "speaker"
      AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "earpiece"
      else -> "other"
    }
}
