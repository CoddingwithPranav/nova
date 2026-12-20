package expo.modules.audioroute

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Keeps the microphone alive with the screen off.
 *
 * Android stops a background app's microphone within seconds; a foreground
 * service of type `microphone` is the only sanctioned way to keep talking to
 * Nova through earbuds with the phone in a pocket. It holds nothing itself —
 * capture and playback live in the module — it is the ongoing notification
 * that says the microphone is open, which is also the point: a microphone that
 * can stay on must never be ambiguous about whether it is.
 *
 * The notification carries what she is doing (Listening, Thinking, Speaking,
 * Say "Nova") and two buttons — **Stop** (her reply, or the turn) and **End
 * voice** — so she can be silenced from the lock screen without unlocking.
 * A button arrives back here as an intent and goes to the module through
 * `onAction`, which turns it into a JavaScript event.
 */
class VoiceService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        onAction?.invoke("stop")
        return START_NOT_STICKY
      }
      ACTION_END -> {
        onAction?.invoke("end")
        return START_NOT_STICKY
      }
    }
    val notification = notification(this)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    // The app was swiped away: nothing is left to hear what the microphone takes.
    stopSelf()
  }

  companion object {
    private const val CHANNEL_ID = "nova_voice"
    private const val NOTIFICATION_ID = 4107
    private const val ACTION_STOP = "expo.modules.audioroute.STOP"
    private const val ACTION_END = "expo.modules.audioroute.END"

    /** Set by the module while voice is on: a notification button was pressed. */
    @Volatile var onAction: ((String) -> Unit)? = null

    /** What the notification currently says; kept so a restart of the service shows it again. */
    @Volatile private var title = "Nova"
    @Volatile private var text = "Listening"
    @Volatile private var speaking = false

    fun start(context: Context) {
      val intent = Intent(context, VoiceService::class.java)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent) else context.startService(intent)
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, VoiceService::class.java))
      title = "Nova"
      text = "Listening"
      speaking = false
    }

    /** Rewrites the ongoing notification in place. */
    fun update(context: Context, newTitle: String, newText: String, isSpeaking: Boolean) {
      title = newTitle
      text = newText
      speaking = isSpeaking
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      manager.notify(NOTIFICATION_ID, notification(context))
    }

    private fun action(context: Context, name: String, requestCode: Int): PendingIntent =
      PendingIntent.getService(
        context,
        requestCode,
        Intent(context, VoiceService::class.java).setAction(name),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )

    private fun notification(context: Context): Notification {
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        manager.createNotificationChannel(
          NotificationChannel(CHANNEL_ID, "Voice", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Shown while Nova's microphone is open"
            setShowBadge(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
          },
        )
      }
      val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
      val open = launch?.let {
        PendingIntent.getActivity(context, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      }
      val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(context, CHANNEL_ID)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context)
      }
      @Suppress("DEPRECATION")
      val stop = Notification.Action.Builder(
        android.R.drawable.ic_media_pause,
        if (speaking) "Stop speaking" else "Stop",
        action(context, ACTION_STOP, 1),
      ).build()
      @Suppress("DEPRECATION")
      val end = Notification.Action.Builder(
        android.R.drawable.ic_menu_close_clear_cancel,
        "End voice",
        action(context, ACTION_END, 2),
      ).build()
      return builder
        .setContentTitle(title)
        .setContentText(text)
        .setSmallIcon(android.R.drawable.ic_btn_speak_now)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setVisibility(Notification.VISIBILITY_PUBLIC)
        .setCategory(Notification.CATEGORY_CALL)
        .addAction(stop)
        .addAction(end)
        .apply { if (open != null) setContentIntent(open) }
        .build()
    }
  }
}
