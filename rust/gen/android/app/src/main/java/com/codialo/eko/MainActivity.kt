package com.codialo.eko

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  /** Closing this activity ends the process, and with it the audio. */
  @Deprecated("The web view calls this when it has no page to go back to.")
  override fun onBackPressed() {
    moveTaskToBack(true)
  }
}
