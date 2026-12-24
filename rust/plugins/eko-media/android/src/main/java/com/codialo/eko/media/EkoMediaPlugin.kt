package com.codialo.eko.media

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class PlaybackArgs {
  var paused: Boolean = false
}

@InvokeArg
class LiveArgs {
  var live: Boolean = false
}

@TauriPlugin
class EkoMediaPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun setPlaybackPaused(invoke: Invoke) {
    val args = invoke.parseArgs(PlaybackArgs::class.java)
    activity.runOnUiThread {
      if (EkoMediaService.setPaused(args.paused)) invoke.resolve()
      else invoke.reject("The audio session is not ready. Try again.")
    }
  }

  @Command
  fun setLive(invoke: Invoke) {
    val args = invoke.parseArgs(LiveArgs::class.java)
    activity.runOnUiThread {
      EkoMediaService.setLive(args.live)
      invoke.resolve()
    }
  }

  @Command
  fun startSession(invoke: Invoke) {
    activity.runOnUiThread {
      EkoMediaBridge.setNativePlaybackPaused(false)
      try {
        EkoMediaService.start(activity)
        invoke.resolve()
      } catch (error: IllegalStateException) {
        invoke.reject("Android did not allow background playback: ${error.message}")
      }
    }
  }

  @Command
  fun stopSession(invoke: Invoke) {
    activity.runOnUiThread {
      EkoMediaService.stop(activity)
      EkoMediaBridge.setNativePlaybackPaused(true)
      invoke.resolve()
    }
  }
}
