package com.codialo.eko.update

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.util.Log
import androidx.core.content.IntentCompat

/** Hears how an install went. A successful one ends this process first, so it is never heard. */
class EkoUpdateReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
      PackageInstaller.STATUS_PENDING_USER_ACTION -> {
        EkoUpdater.userMustConfirm()
        val confirm = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
        if (intent.getBooleanExtra(ASKED, false) && confirm != null) {
          context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } else {
          // Nobody is looking. eko offers the update the next time it is open.
          val id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
          if (id != -1) context.packageManager.packageInstaller.abandonSession(id)
        }
      }
      PackageInstaller.STATUS_SUCCESS, PackageInstaller.STATUS_FAILURE_ABORTED -> Unit
      else -> {
        Log.w("EkoUpdater", "Update failed ($status): ${intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)}")
        EkoUpdater.discard(context)
      }
    }
  }

  companion object {
    const val ASKED = "asked"
  }
}
