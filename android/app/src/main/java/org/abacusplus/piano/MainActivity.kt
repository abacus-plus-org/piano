package org.abacusplus.piano

import android.app.Activity
import android.app.ActivityManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.app.PendingIntent
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.os.Build
import android.media.midi.MidiDevice
import android.media.midi.MidiDeviceInfo
import android.media.midi.MidiManager
import android.media.midi.MidiOutputPort
import android.media.midi.MidiReceiver
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import android.Manifest
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Collections
import java.util.Date
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

private const val LIVE_URL = "https://abacus-plus-org.github.io/piano/"
// Bundled copy is served on an https origin so the page stays a secure context and fetch() works.
private const val ASSET_HOST = "appassets.androidplatform.net"
private const val LOCAL_URL = "https://$ASSET_HOST/index.html"
private const val THEME_PREFS = "aplus.theme"
private const val THEME_BG_KEY = "bg"
private const val THEME_BG_DEFAULT = "#14110e"
private const val NOTIFY_ASKED_KEY = "notifyAsked"
private const val NOTIFY_REQ = 1
private const val MIC_REQ = 2
private const val ACTION_USB_PERMISSION = "org.abacusplus.piano.USB_PERMISSION"
private const val CASIO_VENDOR = 0x07cf // class-vendor-specific MIDI (Linux reads them as plain USB-MIDI packets)
private const val USB_LOG_MAX = 50

class MainActivity : Activity() {
    private lateinit var web: WebView
    private val main = Handler(Looper.getMainLooper())
    private var midi: MidiManager? = null
    private val open = mutableMapOf<Int, Pair<MidiDevice, List<MidiOutputPort>>>()
    private val names = mutableMapOf<Int, String>()
    @Volatile private var inputsJson = "[]"
    private val pending = mutableSetOf<Int>()
    // What happened to each MIDI device we tried to open, and recent events, for the Help tab.
    private val openResults = ConcurrentHashMap<Int, String>()
    private val events = Collections.synchronizedList(mutableListOf<String>())
    private val THEME_COLOR_HEX = Regex("^#[0-9a-fA-F]{6}$")
    @Volatile private var visible = false
    private var callbackRegistered = false
    private var pendingMicRequest: PermissionRequest? = null
    private var micAskedFromPage = false
    private var sampleRecorder: NativeSampleRecorder? = null

    // Tap-to-connect USB fallback for keyboards MidiManager doesn't list (e.g. Casio CTK-720).
    private var usbLink: UsbMidiLink? = null
    private var usbLinkId = 0
    private var usbLinkDev: String? = null
    private var usbPending: UsbDevice? = null
    private var usbNoAuto: String? = null // a device whose link failed; no silent retry until it is replugged
    private val usbPackets = Collections.synchronizedList(mutableListOf<String>())
    @Volatile private var usbRealtime = 0

    private val usbReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val dev = intent.getParcelableExtra<UsbDevice>(UsbManager.EXTRA_DEVICE)
            log("${intent.action?.substringAfterLast('_')?.lowercase()}: USB ${dev?.productName ?: dev?.deviceName}")
            when (intent.action) {
                ACTION_USB_PERMISSION -> handleUsbPermission(intent)
                UsbManager.ACTION_USB_DEVICE_ATTACHED -> usbNoAuto = null
                UsbManager.ACTION_USB_DEVICE_DETACHED -> if (dev?.deviceName == usbLinkDev) closeUsb()
            }
            main.postDelayed(::scan, 1000) // MidiManager can lag behind the USB event
        }
    }

    private val deviceCallback = object : MidiManager.DeviceCallback() {
        override fun onDeviceAdded(info: MidiDeviceInfo) { log("MIDI added: ${name(info)}"); openDevice(info) }
        override fun onDeviceRemoved(info: MidiDeviceInfo) { log("MIDI removed: ${name(info)}"); closeDevice(info.id) }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        live = this
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val themeBg = loadThemeBg()
        applyThemeColor(themeBg, persist = false)
        web = WebView(this)
        web.setBackgroundColor(themeBg)
        setContentView(web)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.mediaPlaybackRequiresUserGesture = false
        web.addJavascriptInterface(object {
            @JavascriptInterface fun inputs(): String { main.post(::scan); return inputsJson }
            @JavascriptInterface fun diag(): String = diagJson()
            @JavascriptInterface fun usbPending(): String = usbPending?.let { usbName(it) } ?: ""
            @JavascriptInterface fun usbConnect() { main.post { requestUsbConnect() } }
            @JavascriptInterface fun setThemeColor(hex: String) {
                if (!hex.matches(THEME_COLOR_HEX)) return
                val color = Color.parseColor(hex)
                main.post { applyThemeColor(color) }
            }
            // Native sound (phase 1: Soft Piano and Rock). The page checks nativeSound() before using these.
            @JavascriptInterface fun nativeSound(): String = NativeSound.capsJson()
            @JavascriptInterface fun soundConfig(json: String) {
                val o = try { JSONObject(json) } catch (e: Exception) { return }
                NativeSound.config(o.optBoolean("enabled", true), o.optDouble("volume", 0.7),
                    o.optString("profile", "small-speaker"), o.optString("voice", ""))
            }
            @JavascriptInterface fun noteOn(note: Int, vel: Int) {
                NativeSound.unpauseKeyboard()
                NativeSound.noteOn(note, vel)
                askNotificationsOnce()
            }
            @JavascriptInterface fun noteOff(note: Int) = NativeSound.noteOff(note, false)
            @JavascriptInterface fun allNotesOff() = NativeSound.allNotesOff()
            @JavascriptInterface fun beatStart(id: String, bpm: Double): Boolean =
                NativeSound.beatStart(id, bpm).also { if (it) askNotificationsOnce() }
            @JavascriptInterface fun beatStop() = NativeSound.beatStop()
            @JavascriptInterface fun beatBpm(bpm: Double) = NativeSound.beatBpm(bpm)
            // Sample recorder: ask for the app mic permission before the page calls getUserMedia,
            // so the system dialog does not cancel the WebView permission request.
            @JavascriptInterface fun micPermission(): String =
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) "granted" else "prompt"
            @JavascriptInterface fun requestMicPermission() { main.post { requestMicFromPage() } }
            // Native mic capture for the Sample voice (WebView getUserMedia can fail even when RECORD_AUDIO is granted).
            @JavascriptInterface fun sampleRecStart(): Boolean = startNativeSample()
            @JavascriptInterface fun sampleRecStop() { sampleRecorder?.stop() }
            @JavascriptInterface fun sampleRecCancel() { sampleRecorder?.cancel() }
        }, "AplusNative")
        web.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                main.post {
                    if (isFinishing || PermissionRequest.RESOURCE_AUDIO_CAPTURE !in request.resources) {
                        request.deny()
                        return@post
                    }
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                    } else {
                        pendingMicRequest?.deny()
                        pendingMicRequest = request
                        requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MIC_REQ)
                    }
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                // Keep the pending request while the system permission dialog is up.
                // The dialog can cancel the WebView request; the result callback still grants or denies.
            }
        }
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, req: WebResourceRequest): WebResourceResponse? {
                if (req.isForMainFrame && req.method == "GET" && isLiveDocument(req.url)) {
                    return fetchLiveDocument(req.url)
                }
                if (req.url.host != ASSET_HOST) return null
                val path = req.url.path?.trimStart('/').orEmpty().ifEmpty { "index.html" }
                val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(path.substringAfterLast('.'))
                    ?: if (path.endsWith(".js")) "text/javascript" else "application/octet-stream"
                return try {
                    WebResourceResponse(mime, "utf-8", assets.open(path))
                } catch (e: java.io.IOException) {
                    WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, null)
                }
            }

            override fun onReceivedError(view: WebView, req: WebResourceRequest, err: WebResourceError) {
                // Offline or the site is unreachable: use the bundled copy.
                if (req.isForMainFrame && req.url.host != ASSET_HOST) view.loadUrl(LOCAL_URL)
            }
        }
        NativeSound.init(this)
        NativeSound.onStopped = ::onNativeStopped
        NativeSound.onPlaying = ::askNotificationsOnce
        NativeSound.onPaused = ::onNativePaused
        NativeSound.onResumed = ::onNativeResumed
        if (packageManager.hasSystemFeature(PackageManager.FEATURE_MIDI)) {
            midi = getSystemService(MidiManager::class.java)
        }
        val usbFilter = IntentFilter(UsbManager.ACTION_USB_DEVICE_ATTACHED).apply {
            addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
            addAction(ACTION_USB_PERMISSION)
        }
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(usbReceiver, usbFilter, RECEIVER_NOT_EXPORTED)
        else registerReceiver(usbReceiver, usbFilter)
        log("started, Android ${Build.VERSION.SDK_INT}")
        web.loadUrl(LIVE_URL)
    }

    override fun onResume() {
        super.onResume()
        visible = true
        web.onResume()
        // If the user granted notifications in Settings while we were backgrounded, show the notice.
        if (PlaybackService.running && notificationsAllowed()) PlaybackService.refresh(this)
        syncNativeUi()
        val m = midi
        if (m != null && !callbackRegistered) { m.registerDeviceCallback(deviceCallback, main); callbackRegistered = true }
        scan()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        scan() // new intent while already running (singleTop)
    }

    override fun onPause() {
        visible = false
        sampleRecorder?.cancel()
        // While native sound keeps playing (service running), keyboards stay open and drive it directly.
        // Otherwise close on pause and reopen on resume so a stale connection never survives a background.
        if (!PlaybackService.active) {
            val beatWasOn = NativeSound.beatPlaying // only if the service could not start
            releaseBackground()
            if (beatWasOn) web.evaluateJavascript("window.aplusNativeStopped && aplusNativeStopped()", null)
        }
        web.onPause()
        super.onPause()
    }

    private fun releaseBackground() {
        if (callbackRegistered) { midi?.unregisterDeviceCallback(deviceCallback); callbackRegistered = false }
        open.keys.toList().forEach(::closeDevice)
        closeUsb(refresh = false)
        NativeSound.shutdown()
    }

    // The service stopped (swipe-away, idle timeout, or task removed).
    private fun onNativeStopped() {
        if (!visible) releaseBackground()
        if (::web.isInitialized) web.evaluateJavascript("window.aplusNativeStopped && aplusNativeStopped()", null)
    }

    private fun onNativePaused() {
        if (::web.isInitialized) web.evaluateJavascript("window.aplusNativePaused && aplusNativePaused()", null)
    }

    private fun onNativeResumed() {
        if (!::web.isInitialized) return
        val id = NativeSound.lastBeatId
        if (NativeSound.beatPlaying && id != null) {
            web.evaluateJavascript("window.aplusNativeResumed && aplusNativeResumed(${JSONObject.quote(id)}, ${NativeSound.lastBpm})", null)
        }
    }

    // After a process restart or a missed event, match the page's Play/Stop button to the service.
    private fun syncNativeUi() {
        when {
            !PlaybackService.running -> {}
            PlaybackService.paused -> onNativePaused()
            NativeSound.beatPlaying -> onNativeResumed()
        }
    }

    // Asked once, at first native playback (MIDI, on-screen note, or Play), on Android 13+.
    // If denied, playback still works; the ongoing notice is then only listed in the system's
    // active-apps (Task Manager) panel. A notice posted before the grant is dropped, so we
    // re-post in onRequestPermissionsResult after the user allows it.
    private fun notificationsAllowed(): Boolean =
        Build.VERSION.SDK_INT < 33 || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun askNotificationsOnce() {
        main.post {
            if (Build.VERSION.SDK_INT < 33 || isFinishing || notificationsAllowed()) return@post
            val prefs = getSharedPreferences(THEME_PREFS, MODE_PRIVATE)
            if (prefs.getBoolean(NOTIFY_ASKED_KEY, false)) return@post
            prefs.edit().putBoolean(NOTIFY_ASKED_KEY, true).apply()
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFY_REQ)
        }
    }

    private fun startNativeSample(): Boolean {
        val rec = sampleRecorder ?: NativeSampleRecorder(applicationContext).also { sampleRecorder = it }
        return rec.start(
            onDone = { sampleRate, pcm ->
                val b64 = NativeSampleRecorder.encodePcm16(pcm, pcm.size)
                main.post {
                    if (::web.isInitialized) {
                        web.evaluateJavascript(
                            "window.aplusNativeSample && aplusNativeSample(" + sampleRate + "," + org.json.JSONObject.quote(b64) + ")",
                            null
                        )
                    }
                }
            },
            onError = { msg ->
                main.post {
                    if (::web.isInitialized) {
                        web.evaluateJavascript(
                            "window.aplusNativeSampleError && aplusNativeSampleError(" + org.json.JSONObject.quote(msg) + ")",
                            null
                        )
                    }
                }
            }
        )
    }

    private fun requestMicFromPage() {
        if (isFinishing) return
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            tellPageMic(true)
            return
        }
        micAskedFromPage = true
        requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MIC_REQ)
    }

    private fun tellPageMic(granted: Boolean) {
        if (!::web.isInitialized) return
        web.evaluateJavascript("window.aplusMicPermission && aplusMicPermission(" + granted + ")", null)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
        when (requestCode) {
            NOTIFY_REQ -> if (granted) PlaybackService.refresh(this)
            MIC_REQ -> {
                val req = pendingMicRequest
                pendingMicRequest = null
                if (req != null) {
                    try {
                        if (granted) req.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                        else req.deny()
                    } catch (e: Exception) {
                        // The WebView request may already have been canceled by the permission dialog.
                    }
                }
                if (micAskedFromPage) {
                    micAskedFromPage = false
                    tellPageMic(granted)
                }
            }
        }
    }

    override fun onDestroy() {
        if (live === this) live = null
        NativeSound.onStopped = null
        NativeSound.onPlaying = null
        NativeSound.onPaused = null
        NativeSound.onResumed = null
        PlaybackService.stop(this)
        releaseBackground()
        sampleRecorder?.cancel()
        sampleRecorder = null
        pendingMicRequest?.deny()
        pendingMicRequest = null
        unregisterReceiver(usbReceiver)
        web.destroy()
        super.onDestroy()
    }

    // Live index only — not ?v= CSS/JS, songs, or other assets.
    private fun isLiveDocument(url: Uri): Boolean {
        if (url.host != "abacus-plus-org.github.io") return false
        val path = url.path ?: return false
        return path == "/piano" || path == "/piano/" || path == "/piano/index.html"
    }

    // Revalidate the document (Cache-Control: no-cache). If this fails
    // (offline), return null so WebView can use its cache, then the
    // existing onReceivedError fallback to the bundled copy.
    private fun fetchLiveDocument(url: Uri): WebResourceResponse? {
        var conn: HttpURLConnection? = null
        return try {
            conn = URL(url.toString()).openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = true
            conn.connectTimeout = 4000
            conn.readTimeout = 4000
            conn.useCaches = false
            conn.setRequestProperty("Cache-Control", "no-cache")
            conn.setRequestProperty("Pragma", "no-cache")
            conn.setRequestProperty("Accept", "text/html")
            val code = conn.responseCode
            if (code !in 200..299) return null
            val contentType = conn.contentType ?: "text/html; charset=utf-8"
            val mime = contentType.substringBefore(";").trim().ifEmpty { "text/html" }
            val encoding = contentType.substringAfter("charset=", "utf-8").substringBefore(";").trim().ifEmpty { "utf-8" }
            val headers = mutableMapOf<String, String>()
            for (key in listOf("Cache-Control", "ETag", "Last-Modified", "Expires")) {
                conn.getHeaderField(key)?.let { headers[key] = it }
            }
            val bytes = conn.inputStream.use { it.readBytes() }
            WebResourceResponse(mime, encoding, code, "OK", headers, ByteArrayInputStream(bytes))
        } catch (e: Exception) {
            null
        } finally {
            conn?.disconnect()
        }
    }

    @Deprecated("Activity back handling without AndroidX")
    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else @Suppress("DEPRECATION") super.onBackPressed()
    }

    private fun loadThemeBg(): Int {
        val hex = getSharedPreferences(THEME_PREFS, MODE_PRIVATE).getString(THEME_BG_KEY, THEME_BG_DEFAULT)
        return if (hex != null && hex.matches(THEME_COLOR_HEX)) Color.parseColor(hex) else Color.parseColor(THEME_BG_DEFAULT)
    }

    private fun saveThemeBg(color: Int) {
        val hex = String.format("#%06x", color and 0xFFFFFF)
        getSharedPreferences(THEME_PREFS, MODE_PRIVATE).edit().putString(THEME_BG_KEY, hex).apply()
    }

    @Suppress("DEPRECATION")
    private fun applyThemeColor(color: Int, persist: Boolean = true) {
        window.statusBarColor = color
        window.navigationBarColor = color
        window.setBackgroundDrawable(ColorDrawable(color))
        window.decorView.setBackgroundColor(color)
        if (this::web.isInitialized) web.setBackgroundColor(color)
        val label = applicationInfo.loadLabel(packageManager).toString()
        val desc = if (Build.VERSION.SDK_INT >= 33) {
            ActivityManager.TaskDescription.Builder()
                .setLabel(label)
                .setPrimaryColor(color)
                .build()
        } else if (Build.VERSION.SDK_INT >= 28) {
            ActivityManager.TaskDescription(label, applicationInfo.icon, color)
        } else {
            ActivityManager.TaskDescription(label, null, color)
        }
        setTaskDescription(desc)
        if (persist) saveThemeBg(color)
    }

    private fun name(info: MidiDeviceInfo) =
        info.properties.getString(MidiDeviceInfo.PROPERTY_NAME)
            ?: info.properties.getString(MidiDeviceInfo.PROPERTY_PRODUCT) ?: "MIDI device ${info.id}"

    private fun midiDevices(): List<MidiDeviceInfo> {
        val m = midi ?: return emptyList()
        // devices is deprecated from API 33, where the transport query replaces it.
        return if (Build.VERSION.SDK_INT >= 33) m.getDevicesForTransport(MidiManager.TRANSPORT_MIDI_BYTE_STREAM).toList()
        else @Suppress("DEPRECATION") m.devices.toList()
    }

    private fun scan() {
        try { midiDevices().forEach(::openDevice) } catch (e: Exception) { log("scan failed: $e") }
        usbRefresh()
    }

    private fun usbName(d: UsbDevice) = d.productName ?: d.deviceName

    // The bulk or interrupt IN endpoint of a USB-MIDI interface, or of Casio's vendor-specific one
    // (Linux treats 0x07cf:0x6802 as Yamaha-style MIDI, which may use an interrupt IN). Other USB gear is not ours to open.
    private fun usbMidiIn(d: UsbDevice): Pair<UsbInterface, UsbEndpoint>? {
        for (n in 0 until d.interfaceCount) {
            val i = d.getInterface(n)
            val usbMidi = i.interfaceClass == UsbConstants.USB_CLASS_AUDIO && i.interfaceSubclass == 3
            val casio = d.vendorId == CASIO_VENDOR && i.interfaceClass == UsbConstants.USB_CLASS_VENDOR_SPEC
            if (!usbMidi && !casio) continue
            for (e in 0 until i.endpointCount) {
                val ep = i.getEndpoint(e)
                val xfer = ep.type == UsbConstants.USB_ENDPOINT_XFER_BULK || ep.type == UsbConstants.USB_ENDPOINT_XFER_INT
                if (xfer && ep.direction == UsbConstants.USB_DIR_IN) return i to ep
            }
        }
        return null
    }

    // MidiManager stays the default: only a USB MIDI keyboard it does not list is offered here.
    @Suppress("DEPRECATION")
    private fun usbCandidate(): UsbDevice? {
        val usb = getSystemService(UsbManager::class.java) ?: return null
        val listed = midiDevices().mapNotNull { it.properties.getParcelable<UsbDevice>(MidiDeviceInfo.PROPERTY_USB_DEVICE)?.deviceName }
        return usb.deviceList.values.firstOrNull { it.deviceName !in listed && usbMidiIn(it) != null }
    }

    private fun usbRefresh() {
        if (usbLink != null) return
        val d = try { usbCandidate() } catch (e: Exception) { log("USB check failed: $e"); null }
        // Permission already held (tapped earlier, still plugged in): reconnect without asking again.
        if (d != null && d.deviceName != usbNoAuto && getSystemService(UsbManager::class.java).hasPermission(d)) { openUsb(d); return }
        setUsbPending(d)
    }

    private fun setUsbPending(d: UsbDevice?) {
        if (d?.deviceName == usbPending?.deviceName) return
        usbPending = d
        val name = if (d == null) "\"\"" else JSONObject.quote(usbName(d))
        if (::web.isInitialized) web.evaluateJavascript("window.aplusUsbPending && aplusUsbPending($name)", null)
    }

    private fun requestUsbConnect() {
        val d = usbPending ?: try { usbCandidate() } catch (e: Exception) { null }
        log("USB tap, pending " + (d?.let { usbName(it) } ?: "none"))
        if (d == null) return
        usbPending = d
        val usb = getSystemService(UsbManager::class.java)
        if (usb.hasPermission(d)) { openUsb(d); return }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
        val intent = Intent(this, UsbPermissionReceiver::class.java).setAction(ACTION_USB_PERMISSION).setPackage(packageName)
        try {
            usb.requestPermission(d, PendingIntent.getBroadcast(this, 0, intent, flags))
            log("USB permission requested: ${usbName(d)}")
        } catch (e: Exception) {
            log("USB permission request failed: $e")
        }
    }

    fun handleUsbPermission(intent: Intent) {
        val dev = intent.getParcelableExtra<UsbDevice>(UsbManager.EXTRA_DEVICE)
        val granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
        log("USB permission: ${if (granted) "granted" else "denied"} for ${dev?.let { usbName(it) } ?: "none"}")
        if (granted && dev != null) openUsb(dev)
    }

    private fun openUsb(d: UsbDevice) {
        if (isFinishing) { log("USB open skipped: activity finishing"); return }
        if (usbLink != null) { log("USB open skipped: already linked"); return }
        val found = usbMidiIn(d)
        if (found == null) { log("USB open failed: no bulk or interrupt IN endpoint on ${usbName(d)}"); return }
        val (iface, ep) = found
        val usb = getSystemService(UsbManager::class.java)
        val conn = usb.openDevice(d)
        if (conn == null) {
            usbNoAuto = d.deviceName
            log("USB open failed: openDevice returned null for ${usbName(d)}")
            return
        }
        if (!conn.claimInterface(iface, true)) {
            conn.close()
            usbNoAuto = d.deviceName
            log("USB open failed: claimInterface ${iface.id} failed for ${usbName(d)}")
            return
        }
        if (iface.alternateSetting != 0) conn.setInterface(iface)
        val id = -d.deviceId // never equals a MidiManager id
        usbLinkId = id
        usbLinkDev = d.deviceName
        usbPackets.clear()
        usbRealtime = 0
        usbLink = UsbMidiLink(conn, iface, ep, ::logUsbPacket,
            { msg -> NativeSound.midi(id, msg); if (visible) send(id, msg) },
            { main.post { log("USB read stopped: ${usbName(d)}"); usbNoAuto = d.deviceName; closeUsb() } }).also { it.start() }
        names[id] = usbName(d)
        log("USB MIDI: ${usbName(d)}, interface ${iface.id} ${iface.interfaceClass}/${iface.interfaceSubclass}, endpoint 0x%02X max ${ep.maxPacketSize}".format(ep.address))
        pushDevices() // the page must see the keyboard before the Connect prompt goes away
        setUsbPending(null)
    }

    private fun closeUsb(refresh: Boolean = true) {
        val link = usbLink ?: return
        link.close()
        usbLink = null
        usbLinkDev = null
        names.remove(usbLinkId)
        NativeSound.deviceGone(usbLinkId, open.isEmpty())
        if (refresh) { pushDevices(); usbRefresh() }
    }

    // Reader thread. Keyboards send Active Sensing (FE) ~3 times a second; count those so they don't push the notes out of the log.
    private fun logUsbPacket(buf: ByteArray, at: Int) {
        if (buf[at].toInt() == 0) return
        if ((buf[at].toInt() and 0x0F) == 0x0F && (buf[at + 1].toInt() and 0xFF) == 0xFE) { usbRealtime++; return }
        usbPackets.add(SimpleDateFormat("HH:mm:ss.SSS", Locale.US).format(Date()) + " " + UsbMidiPackets.hex(buf, at))
        if (usbPackets.size > USB_LOG_MAX) usbPackets.removeAt(0)
    }

    // A keyboard's keys arrive on its output ports.
    private fun openDevice(info: MidiDeviceInfo) {
        val m = midi ?: return
        val id = info.id
        if (open.containsKey(id) || !pending.add(id)) return
        if (info.outputPortCount == 0) {
            pending.remove(id)
            openResults[id] = "skipped: no output ports"
            return
        }
        try {
            m.openDevice(info, { device ->
                pending.remove(id)
                if (device == null) {
                    openResults[id] = "openDevice returned null"
                    log("open failed (null): ${name(info)}")
                    return@openDevice
                }
                if (open.containsKey(id) || isFinishing) { device.close(); return@openDevice }
                val ports = (0 until info.outputPortCount).mapNotNull { i ->
                    device.openOutputPort(i)?.also { port ->
                        // Native sound first (works with the screen off); the page only while it is visible.
                        val splitter = MidiSplitter { msg -> NativeSound.midi(id, msg); if (visible) send(id, msg) }
                        port.connect(object : MidiReceiver() {
                            override fun onSend(data: ByteArray, offset: Int, count: Int, timestamp: Long) =
                                splitter.feed(data, offset, count)
                        })
                    }
                }
                openResults[id] = "opened ${ports.size} of ${info.outputPortCount} output ports"
                if (ports.isEmpty()) { device.close(); return@openDevice }
                open[id] = device to ports
                names[id] = name(info)
                pushDevices()
            }, main)
        } catch (e: Exception) {
            pending.remove(id)
            openResults[id] = "exception: $e"
            log("open failed: ${name(info)}: $e")
        }
    }

    private fun closeDevice(id: Int) {
        val (device, ports) = open.remove(id) ?: return
        NativeSound.deviceGone(id, open.isEmpty())
        openResults.remove(id)
        names.remove(id)
        ports.forEach { it.close() }
        device.close()
        pushDevices()
    }

    private fun pushDevices() {
        inputsJson = JSONArray(names.map { (id, name) -> JSONObject().put("id", id).put("name", name) }).toString()
        web.evaluateJavascript("window.aplusMidiDevices && aplusMidiDevices($inputsJson)", null)
    }

    // Called on the port's own thread; the WebView must be used from the UI thread.
    private fun send(id: Int, msg: IntArray) = main.post {
        web.evaluateJavascript("window.aplusMidiMessage && aplusMidiMessage($id, [${msg.joinToString(",")}])", null)
    }

    private fun log(text: String) {
        events.add(SimpleDateFormat("HH:mm:ss", Locale.US).format(Date()) + " " + text)
        if (events.size > 30) events.removeAt(0)
        main.post { if (::web.isInitialized) web.evaluateJavascript("window.aplusMidiDevices && aplusMidiDevices($inputsJson)", null) }
    }

    // Everything the Help tab shows about the phone's USB and MIDI state.
    private fun diagJson(): String {
        val o = JSONObject()
            .put("sdk", Build.VERSION.SDK_INT)
            .put("featureMidi", packageManager.hasSystemFeature(PackageManager.FEATURE_MIDI))
            .put("featureUsbHost", packageManager.hasSystemFeature(PackageManager.FEATURE_USB_HOST))
            .put("midiManager", midi != null)
        o.put("midi", JSONArray().also { a ->
            try {
                midiDevices().forEach { i ->
                    a.put(JSONObject().put("id", i.id).put("name", name(i)).put("type", i.type)
                        .put("inputs", i.inputPortCount).put("outputs", i.outputPortCount)
                        .put("open", openResults[i.id] ?: "not tried"))
                }
            } catch (e: Exception) { a.put(JSONObject().put("name", "error: $e")) }
        })
        o.put("usb", JSONArray().also { a ->
            try {
                val usb = getSystemService(UsbManager::class.java)
                usb.deviceList.values.forEach { d ->
                    val ifaces = JSONArray()
                    for (n in 0 until d.interfaceCount) {
                        d.getInterface(n).let { ifaces.put(JSONArray().put(it.interfaceClass).put(it.interfaceSubclass)) }
                    }
                    a.put(JSONObject().put("name", d.productName ?: d.deviceName).put("vendorId", d.vendorId)
                        .put("productId", d.productId).put("permission", usb.hasPermission(d)).put("interfaces", ifaces))
                }
            } catch (e: Exception) { a.put(JSONObject().put("name", "error: $e")) }
        })
        o.put("usbLink", usbLinkDev != null)
        o.put("usbPackets", JSONArray(synchronized(usbPackets) { usbPackets.toList() }))
        o.put("usbActiveSensing", usbRealtime)
        o.put("sound", NativeSound.diagJson())
        o.put("events", JSONArray(synchronized(events) { events.toList() }))
        return o.toString()
    }

    companion object {
        @Volatile private var live: MainActivity? = null
        fun onPermissionBroadcast(intent: Intent) {
            val a = live
            if (a != null) a.main.post { a.handleUsbPermission(intent) }
        }
    }
}
