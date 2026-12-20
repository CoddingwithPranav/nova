package expo.modules.novawidgets

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.os.Bundle

/**
 * The two animated widgets. Drawing is off the main thread (`goAsync`): thirty
 * brain frames take a moment on an older phone, and a broadcast receiver that
 * blocks is killed.
 */
abstract class NovaAnimatedWidget(private val isOrb: Boolean) : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) = draw(context, ids)

  override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) =
    draw(context, intArrayOf(id))

  private fun draw(context: Context, ids: IntArray) {
    val pending = goAsync()
    Thread({
      try {
        NovaWidgets.update(context.applicationContext, ids, isOrb)
      } finally {
        pending.finish()
      }
    }, "nova-widget-draw").start()
  }
}

class NovaOrbWidget : NovaAnimatedWidget(isOrb = true)

class NovaBrainWidget : NovaAnimatedWidget(isOrb = false)
