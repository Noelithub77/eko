package com.codialo.eko

import android.content.Context
import android.graphics.Color
import android.net.wifi.WifiManager
import android.os.Bundle
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  /** Many phones drop nearby announcements unless an app asks for them. */
  private val nearby by lazy {
    val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
    wifi.createMulticastLock("eko-nearby").apply { setReferenceCounted(false) }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    // eko is always dark, so the clock and battery stay light.
    val bars = SystemBarStyle.dark(Color.TRANSPARENT)
    enableEdgeToEdge(bars, bars)
    super.onCreate(savedInstanceState)
  }

  override fun onStart() {
    super.onStart()
    nearby.acquire()
  }

  override fun onStop() {
    nearby.release()
    super.onStop()
  }

  /** Closing this activity ends the process, and with it the audio. */
  @Deprecated("The web view calls this when it has no page to go back to.")
  override fun onBackPressed() {
    moveTaskToBack(true)
  }
}
