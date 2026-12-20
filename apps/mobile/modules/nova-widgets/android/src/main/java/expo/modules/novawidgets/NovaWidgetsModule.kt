package expo.modules.novawidgets

import android.util.Base64
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * JavaScript's handle on the animated widgets: it sends the state (theme
 * colours, voice state, reviews waiting, the memory graph) and the widgets are
 * redrawn from it. Also callable from the headless widget task.
 */
class NovaWidgetsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("NovaWidgets")

    /**
     * Save the state and redraw, off the JS thread. `orbOnly` for a voice-state
     * change: the orb swaps frame sets and nothing else is touched.
     */
    Function("update") { json: String, orbOnly: Boolean ->
      val context = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()
      WidgetState.save(context, json)
      Thread({ runCatching { NovaWidgets.updateAll(context, orbOnly) } }, "nova-widget-draw").start()
    }

    Function("widgetCount") {
      val context = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()
      val manager = android.appwidget.AppWidgetManager.getInstance(context)
      manager.getAppWidgetIds(android.content.ComponentName(context, NovaOrbWidget::class.java)).size +
        manager.getAppWidgetIds(android.content.ComponentName(context, NovaBrainWidget::class.java)).size
    }

    /** One frame the app recorded from its own orb or brain scene (a base64 PNG). */
    Function("saveFrame") { set: String, version: Double, index: Int, png: String ->
      val context = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()
      NovaWidgets.saveFrame(context, set, version.toLong(), index, Base64.decode(png, Base64.DEFAULT))
    }

    /** A recorded set is complete; the widgets switch to it. */
    Function("framesDone") { set: String, version: Double, count: Int ->
      val context = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()
      Thread({ runCatching { NovaWidgets.framesDone(context, set, version.toLong(), count) } }, "nova-widget-draw").start()
    }
  }
}
