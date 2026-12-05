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
 * Keeps native sound (and the open MIDI ports) alive with the screen off. Starts on the first
 * native note or Play. The notice is a Play/Pause toggle: Pause silences output and leaves
 * foreground (swipe-dismissable); Play re-enters foreground and resumes a beat if one was going.
 * Ends on swipe of the paused notice, the 3-minute idle rule, or when the app's task is removed.
 */
class PlaybackService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private val idleCheck = object : Runnable {
        override fun run() {
            // Timeout only while paused, or while Playing with no beat and no recent notes.
            val due = (paused || NativeSound.idle) &&
                SystemClock.uptimeMillis() - NativeSound.lastActivity > IDLE_MS
            if (due) stopSelf() else main.postDelayed(this, CHECK_MS)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        NativeSound.init(this)
        running = true
        paused = false
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PAUSE -> { enterPaused(); return START_NOT_STICKY }
            ACTION_PLAY -> { enterPlaying(); return START_NOT_STICKY }
            ACTION_DISMISS -> {
                NativeSound.beatStop()
                NativeSound.allNotesOff()
                stopSelf()
                return START_NOT_STICKY
            }
        }
        if (paused) postNotification() else enterPlaying()
        main.removeCallbacks(idleCheck)
        main.postDelayed(idleCheck, CHECK_MS)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        main.removeCallbacks(idleCheck)
        getSystemService(NotificationManager::class.java).cancel(NOTE_ID)
        running = false
        requested = false
        paused = false
        NativeSound.shutdown()
        NativeSound.onStopped?.let { main.post(it) }
        super.onDestroy()
    }

    /** Pause: silence output, leave foreground, keep a swipe-dismissable Play notice. */
    private fun enterPaused() {
        if (!running) return
        paused = true
        NativeSound.pauseOutput()
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_DETACH)
        else @Suppress("DEPRECATION") stopForeground(false)
        postNotification()
        NativeSound.onPaused?.let { main.post(it) }
    }

    /** Play: re-enter foreground and resume the last beat, if any. */
    private fun enterPlaying() {
        paused = false
        NativeSound.resumeOutput()
        val n = notification()
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(NOTE_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
            else startForeground(NOTE_ID, n)
        } catch (e: Exception) {
            // Android 12+ may refuse a background FGS start. Notification actions are a
            // documented exemption; if a device still blocks us, stay audible and show the
            // notice without being a foreground service rather than crash.
            Log.w(TAG, "could not enter foreground", e)
            postNotification()
        }
        NativeSound.onResumed?.let { main.post(it) }
        main.removeCallbacks(idleCheck)
        main.postDelayed(idleCheck, CHECK_MS)
    }

    private fun postNotification() {
        getSystemService(NotificationManager::class.java).notify(NOTE_ID, notification())
    }

    private fun notification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            // v8 used CHANNEL_LEGACY at IMPORTANCE_LOW (no status-bar icon, Silent section).
            // Importance can't be changed on an existing channel, so a new id is required.
            nm.deleteNotificationChannel(CHANNEL_LEGACY)
            if (nm.getNotificationChannel(CHANNEL) == null) {
                nm.createNotificationChannel(NotificationChannel(CHANNEL, "Sound playing", NotificationManager.IMPORTANCE_DEFAULT).apply {
                    description = "Shown while A+Piano is playing or paused"
                    setSound(null, null)
                    enableVibration(false)
                    setShowBadge(false)
                })
            }
        }
        val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        val open = PendingIntent.getActivity(this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), flags)
        val toggleAction = if (paused) ACTION_PLAY else ACTION_PAUSE
        val toggleIntent = Intent(this, PlaybackService::class.java).setAction(toggleAction)
        // Play may re-enter the foreground from the background; a notification action is a
        // documented Android 12+ exemption, and getForegroundService is the matching start.
        val toggle = if (paused && Build.VERSION.SDK_INT >= 26)
            PendingIntent.getForegroundService(this, 1, toggleIntent, flags)
        else
            PendingIntent.getService(this, 1, toggleIntent, flags)
        val dismiss = PendingIntent.getService(this, 2,
            Intent(this, PlaybackService::class.java).setAction(ACTION_DISMISS), flags)
        @Suppress("DEPRECATION")
        val b = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
        val title = if (paused) "A+Piano — Paused" else "A+Piano — Playing"
        b.setSmallIcon(if (paused) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play)
            .setContentTitle(title)
            .setContentIntent(open)
            .setOngoing(!paused)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(Notification.Action.Builder(
                if (paused) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause,
                if (paused) "Play" else "Pause", toggle).build())
            .setStyle(Notification.MediaStyle().setShowActionsInCompactView(0))
        if (paused) b.setDeleteIntent(dismiss)
        if (Build.VERSION.SDK_INT >= 31) b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        return b.build()
    }

    companion object {
        private const val TAG = "AplusSound"
        const val ACTION_PAUSE = "org.abacusplus.piano.PAUSE"
        const val ACTION_PLAY = "org.abacusplus.piano.PLAY"
        const val ACTION_DISMISS = "org.abacusplus.piano.DISMISS"
        private const val CHANNEL_LEGACY = "playback"
        private const val CHANNEL = "playing"
        private const val NOTE_ID = 1
        const val IDLE_MS = 3 * 60 * 1000L
        private const val CHECK_MS = 30 * 1000L
        @Volatile var running = false
            private set
        @Volatile var paused = false
            private set
        @Volatile private var requested = false
        /** Running (including paused), or asked to start and not refused yet. */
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

        /** Re-post the current notice (Playing or Paused) without changing state. */
        fun refresh(ctx: Context) {
            if (!running) return
            ctx.startService(Intent(ctx, PlaybackService::class.java))
        }

        /** Called from the visible app (on-screen note or Play) to leave the paused state. */
        fun unpauseFromApp(ctx: Context) {
            if (!running || !paused) return
            ctx.startService(Intent(ctx, PlaybackService::class.java).setAction(ACTION_PLAY))
        }

        fun stop(ctx: Context) { ctx.stopService(Intent(ctx, PlaybackService::class.java)) }
    }
}
