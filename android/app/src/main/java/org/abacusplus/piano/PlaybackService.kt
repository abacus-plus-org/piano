package org.abacusplus.piano

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.util.Log

/**
 * Keeps native sound (and the open MIDI ports) alive with the screen off. Runs only after the user
 * plays a native note or presses Play on a native beat; stops on the notification's Stop, after
 * [IDLE_MS] with no beat and no notes, or when the app's task is removed (stopWithTask).
 */
class PlaybackService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private val idleCheck = object : Runnable {
        override fun run() {
            if (NativeSound.idle && SystemClock.uptimeMillis() - NativeSound.lastActivity > IDLE_MS) stopSelf()
            else main.postDelayed(this, CHECK_MS)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = true
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            NativeSound.beatStop()
            NativeSound.allNotesOff()
            stopSelf()
            return START_NOT_STICKY
        }
        val n = notification()
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTE_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        else startForeground(NOTE_ID, n)
        main.removeCallbacks(idleCheck)
        main.postDelayed(idleCheck, CHECK_MS)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        main.removeCallbacks(idleCheck)
        running = false
        requested = false
        NativeSound.shutdown()
        NativeSound.onStopped?.invoke()
        super.onDestroy()
    }

    private fun notification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            // v8 used CHANNEL_LEGACY at IMPORTANCE_LOW (no status-bar icon, Silent section).
            // Importance can't be changed on an existing channel, so a new id is required.
            nm.deleteNotificationChannel(CHANNEL_LEGACY)
            if (nm.getNotificationChannel(CHANNEL) == null) {
                nm.createNotificationChannel(NotificationChannel(CHANNEL, "Sound playing", NotificationManager.IMPORTANCE_DEFAULT).apply {
                    description = "Shown while A+Piano keeps playing with the screen off"
                    setSound(null, null)
                    enableVibration(false)
                    setShowBadge(false)
                })
            }
        }
        val open = PendingIntent.getActivity(this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val stop = PendingIntent.getService(this, 1,
            Intent(this, PlaybackService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        @Suppress("DEPRECATION")
        val b = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
        b.setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle("A+Piano")
            .setContentText("Playing · tap Stop to end")
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(Notification.Action.Builder(android.R.drawable.ic_media_pause, "Stop", stop).build())
            .setStyle(Notification.MediaStyle().setShowActionsInCompactView(0))
        if (Build.VERSION.SDK_INT >= 31) b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        return b.build()
    }

    companion object {
        private const val TAG = "AplusSound"
        const val ACTION_STOP = "org.abacusplus.piano.STOP"
        private const val CHANNEL_LEGACY = "playback"
        private const val CHANNEL = "playing"
        private const val NOTE_ID = 1
        const val IDLE_MS = 3 * 60 * 1000L
        private const val CHECK_MS = 30 * 1000L
        @Volatile var running = false
            private set
        @Volatile private var requested = false
        /** Running, or asked to start and not refused yet. */
        val active get() = running || requested

        /** Start once; Android 12+ refuses this from the background, which we log and ignore. */
        fun start(ctx: Context) {
            if (running || requested) return
            requested = true
            try {
                val i = Intent(ctx, PlaybackService::class.java)
                if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
            } catch (e: Exception) {
                requested = false
                Log.w(TAG, "could not start playback service", e)
            }
        }

        /** Re-post the ongoing notice. Needed after POST_NOTIFICATIONS is granted: a notice
         *  posted before the grant is dropped and does not appear when the user later allows it. */
        fun refresh(ctx: Context) {
            if (!running) return
            ctx.startService(Intent(ctx, PlaybackService::class.java))
        }

        fun stop(ctx: Context) { ctx.stopService(Intent(ctx, PlaybackService::class.java)) }
    }
}
