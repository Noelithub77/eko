package com.codialo.eko.update

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.util.Log
import android.webkit.WebView
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.concurrent.Executors

@TauriPlugin
class EkoUpdatePlugin(private val activity: Activity) : Plugin(activity) {
  private val worker = Executors.newSingleThreadExecutor()
  private val context = activity.applicationContext

  override fun load(webView: WebView) {
    ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
      override fun onStop(owner: LifecycleOwner) {
        worker.execute {
          try {
            EkoUpdater.installUnseen(context)
          } catch (error: Exception) {
            Log.w("EkoUpdater", "Could not install the update", error)
          }
        }
      }
    })
  }

  /** Resolves with the version that waits for a tap, if any. */
  @Command
  fun check(invoke: Invoke) {
    worker.execute {
      try {
        val version = EkoUpdater.prepare(context)
        val result = JSObject()
        if (version != null && EkoUpdater.needsUser(context)) result.put("version", version)
        invoke.resolve(result)
      } catch (error: Exception) {
        invoke.reject("Could not check for an update: ${error.message}")
      }
    }
  }

  @Command
  fun install(invoke: Invoke) {
    if (!context.packageManager.canRequestPackageInstalls()) {
      // Android asks for this once per app, on its own settings page.
      activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")))
      return invoke.resolve()
    }
    worker.execute {
      try {
        EkoUpdater.installNow(context)
        invoke.resolve()
      } catch (error: Exception) {
        invoke.reject("Could not install the update: ${error.message}")
      }
    }
  }
}
