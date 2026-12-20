package expo.modules.novawidgets

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import java.io.File
import java.io.FileNotFoundException

/**
 * Hands the launcher the widgets' frames by URI.
 *
 * Thirty bitmaps inside one widget update would cross the 1 MB binder limit
 * and the update would be dropped; a URI is a few bytes, and the launcher
 * reads the file itself. Exported because the launcher is another app — but
 * read-only, and it serves nothing but plain names inside the frames folder.
 */
class WidgetFramesProvider : ContentProvider() {
  override fun onCreate(): Boolean = true

  override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
    if (mode != "r") throw SecurityException("Widget frames are read-only")
    val name = uri.lastPathSegment ?: throw FileNotFoundException()
    if (!NAME.matches(name)) throw FileNotFoundException(name)
    val file = File(NovaWidgets.framesDir(context!!), name)
    if (!file.exists()) throw FileNotFoundException(name)
    return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
  }

  override fun getType(uri: Uri): String = "image/png"

  override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
  override fun insert(uri: Uri, values: ContentValues?): Uri? = null
  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0

  companion object {
    private val NAME = Regex("^[a-z0-9-]+\\.png$")
  }
}
