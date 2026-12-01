package io.timejump.chuanyue

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import androidx.appcompat.app.AppCompatActivity
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.util.Locale

@InvokeArg
class UrlArgs {
    var url: String? = null
}

@InvokeArg
class SystemBarsArgs {
    var background: String? = null
    var dark: Boolean = false
}

@InvokeArg
class CompletionArgs {
    var completionId: String = ""
    var worldId: String = ""
    var title: String = ""
    var excerpt: String = ""
}

@InvokeArg
class FailedArgs {
    var worldId: String = ""
    var title: String = ""
    var status: String = "failed"
    var line: String = ""
    var runId: String = ""
}

@InvokeArg
class NotifyPrefsArgs {
    var progress: Boolean = true
    var excerpt: Boolean = true
    var lockscreen: Boolean = false
    var sound: Boolean = true
}

@InvokeArg
class AwakeArgs { var enabled: Boolean = false }

@InvokeArg
class SettingsTargetArgs { var target: String = "app" }

@InvokeArg
class VolumeTurnArgs { var enabled: Boolean = false }

@InvokeArg
class TtsSpeakArgs {
    var utteranceId: String = ""
    var text: String = ""
    var rate: Float = 1.0f
}

internal object RomCompat {
    private fun prop(key: String): String = try {
        val cls = Class.forName("android.os.SystemProperties")
        val get = cls.getMethod("get", String::class.java, String::class.java)
        (get.invoke(null, key, "") as? String)?.trim().orEmpty()
    } catch (_: Throwable) {
        ""
    }

    /** Detects the 7 OEM ROM families once per process: xiaomi | vivo | oppo | honor | huawei | samsung | generic. */
    private val cachedOem: String by lazy { computeOem() }

    fun detectOem(): String = cachedOem

    private fun computeOem(): String {
        val brand = "${Build.MANUFACTURER} ${Build.BRAND}".lowercase()
        if (
            prop("ro.mi.os.version.name").isNotEmpty() ||
            prop("ro.miui.ui.version.name").isNotEmpty() ||
            listOf("xiaomi", "redmi", "poco", "blackshark").any { brand.contains(it) }
        ) return "xiaomi"

        if (
            prop("ro.vivo.os.version").isNotEmpty() ||
            prop("ro.vivo.os.build.display.id").isNotEmpty() ||
            listOf("vivo", "iqoo").any { brand.contains(it) }
        ) return "vivo"

        if (
            prop("ro.build.version.opporom").isNotEmpty() ||
            prop("ro.build.version.oplusrom").isNotEmpty() ||
            listOf("oppo", "oneplus", "realme", "oplus").any { brand.contains(it) }
        ) return "oppo"

        if (
            prop("ro.magic.api.version").isNotEmpty() ||
            prop("msc.config.magic.version").isNotEmpty() ||
            prop("ro.build.version.magic").isNotEmpty() ||
            brand.contains("honor")
        ) return "honor"

        if (
            prop("ro.build.version.emui").isNotEmpty() ||
            prop("hw_sc.build.platform.version").isNotEmpty() ||
            listOf("huawei", "harmony").any { brand.contains(it) }
        ) return "huawei"

        if (
            prop("ro.build.version.oneui").isNotEmpty() ||
            prop("ro.build.version.sep").isNotEmpty() ||
            brand.contains("samsung")
        ) return "samsung"

        return "generic"
    }

    fun autostartComponents(oem: String): List<ComponentName> {
        val byBrand = linkedMapOf(
            "xiaomi" to listOf(
                ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
                ComponentName("com.miui.securitycenter", "com.miui.powercenter.PowerSettings")
            ),
            "vivo" to listOf(
                ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
                ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager"),
                ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity")
            ),
            "oppo" to listOf(
                ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
                ComponentName("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity"),
                ComponentName("com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"),
                ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity")
            ),
            "honor" to listOf(
                ComponentName("com.hihonor.systemmanager", "com.hihonor.systemmanager.startupmgr.ui.StartupAppControlActivity"),
                ComponentName("com.hihonor.systemmanager", "com.hihonor.systemmanager.optimize.process.ProtectActivity")
            ),
            "huawei" to listOf(
                ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
                ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.appcontrol.activity.StartupAppControlActivity"),
                ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity")
            ),
            "samsung" to listOf(
                ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.usage.SleepingAppsActivity"),
                ComponentName("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity"),
                ComponentName("com.samsung.android.sm_cn", "com.samsung.android.sm.ui.ram.AutoRunActivity")
            )
        )
        val ordered = ArrayList<ComponentName>()
        byBrand[oem]?.let { ordered.addAll(it) }
        for ((brand, list) in byBrand) {
            if (brand != oem) ordered.addAll(list)
        }
        return ordered
    }
}

@TauriPlugin(permissions = [Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")])
class NotificationsPlugin(private val activity: Activity) : Plugin(activity) {
    private var tts: TextToSpeech? = null
    private var ttsPendingCandidate: TextToSpeech? = null
    private var ttsFallbackCandidate: TextToSpeech? = null
    private var ttsReady: Boolean = false
    private var ttsChineseSupported: Boolean = false
    private var ttsInitializing: Boolean = false
    private var ttsInitGeneration: Int = 0
    private var pendingSpeak: Pair<TtsSpeakArgs, Invoke>? = null

    private fun emitTtsEvent(utteranceId: String?, state: String) {
        val id = utteranceId ?: return
        val detailJson = JSONObject()
            .put("utteranceId", id)
            .put("state", state)
            .toString()
        MainActivity.activeInstance?.get()?.emitWebEvent("lishi:tts-event", detailJson)
    }

    private fun safeShutdownTts(engine: TextToSpeech?) {
        if (engine == null) return
        if (tts === engine) {
            tts = null
            ttsReady = false
            ttsChineseSupported = false
        }
        if (ttsPendingCandidate === engine) {
            ttsPendingCandidate = null
        }
        if (ttsFallbackCandidate === engine) {
            ttsFallbackCandidate = null
        }
        try {
            engine.stop()
        } catch (_: Throwable) {
        }
        try {
            engine.shutdown()
        } catch (_: Throwable) {
        }
    }

    private fun resetDeadTts(engine: TextToSpeech) {
        if (tts === engine) {
            ttsInitializing = false
        }
        safeShutdownTts(engine)
    }

    private fun performSpeak(
        engine: TextToSpeech,
        args: TtsSpeakArgs,
        invoke: Invoke,
        allowRebindOnDeadService: Boolean = false
    ) {
        if (!ttsChineseSupported && !configureTtsLanguage(engine)) {
            ttsChineseSupported = true
        }
        val safeRate = if (args.rate.isFinite()) args.rate.coerceIn(0.5f, 2.5f) else 1.0f
        val maxLen = (try {
            TextToSpeech.getMaxSpeechInputLength()
        } catch (_: Throwable) {
            4000
        }).coerceAtLeast(1000) - 32
        val safeText = if (args.text.length > maxLen) {
            val end = if (maxLen > 0 && Character.isHighSurrogate(args.text[maxLen - 1])) maxLen - 1 else maxLen
            args.text.substring(0, end)
        } else {
            args.text
        }
        val ok = try {
            engine.setSpeechRate(safeRate)
            engine.speak(safeText, TextToSpeech.QUEUE_FLUSH, null, args.utteranceId) == TextToSpeech.SUCCESS
        } catch (_: Throwable) {
            false
        }
        if (!ok) {
            resetDeadTts(engine)
            if (allowRebindOnDeadService) {
                pendingSpeak?.second?.resolve(JSObject().put("ok", false))
                pendingSpeak = args to invoke
                startTtsInit()
                return
            }
        }
        invoke.resolve(JSObject().put("ok", ok))
    }

    private fun discoverTtsEngineCandidates(): List<String?> {
        val ordered = LinkedHashSet<String?>()
        val defaultSynth = try {
            Settings.Secure.getString(activity.contentResolver, Settings.Secure.TTS_DEFAULT_SYNTH)
                ?.trim()
                ?.takeIf { it.isNotEmpty() }
        } catch (_: Throwable) {
            null
        }
        if (defaultSynth != null) {
            ordered.add(defaultSynth)
        }
        val intent = Intent("android.intent.action.TTS_SERVICE")
        val queried = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                activity.packageManager.queryIntentServices(
                    intent,
                    PackageManager.ResolveInfoFlags.of(0L)
                )
            } else {
                @Suppress("DEPRECATION")
                activity.packageManager.queryIntentServices(intent, 0)
            }.mapNotNull { it.serviceInfo?.packageName?.trim()?.takeIf(String::isNotEmpty) }
        } catch (_: Throwable) {
            emptyList()
        }
        for (pkg in queried) {
            ordered.add(pkg)
        }
        ordered.add(null)
        return ordered.toList()
    }

    private fun finishTtsInitSuccess(engine: TextToSpeech) {
        val staleActive = tts
        val stalePending = ttsPendingCandidate
        val staleFallback = ttsFallbackCandidate
        ttsPendingCandidate = null
        ttsFallbackCandidate = null
        if (staleActive != null && staleActive !== engine) safeShutdownTts(staleActive)
        if (stalePending != null && stalePending !== engine) safeShutdownTts(stalePending)
        if (staleFallback != null && staleFallback !== engine) safeShutdownTts(staleFallback)
        ttsInitializing = false
        tts = engine
        ttsChineseSupported = true
        try {
            engine.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
            )
        } catch (_: Throwable) {
            // Keep engine default audio attributes if an OEM engine rejects custom attributes.
        }
        engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}

            override fun onDone(utteranceId: String?) {
                emitTtsEvent(utteranceId, "done")
            }

            override fun onStop(utteranceId: String?, interrupted: Boolean) {
                emitTtsEvent(utteranceId, if (interrupted) "interrupted" else "stopped")
            }

            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) {
                emitTtsEvent(utteranceId, "error")
            }

            override fun onError(utteranceId: String?, errorCode: Int) {
                emitTtsEvent(utteranceId, "error")
            }
        })
        ttsReady = true
        val queued = pendingSpeak
        pendingSpeak = null
        if (queued != null) {
            performSpeak(engine, queued.first, queued.second, allowRebindOnDeadService = false)
        }
    }

    private fun startTtsInit() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            Handler(Looper.getMainLooper()).post { startTtsInit() }
            return
        }
        if (ttsInitializing) return
        ttsInitializing = true
        val gen = ++ttsInitGeneration
        val candidates = discoverTtsEngineCandidates()
        initNextTtsCandidate(candidates, 0, gen, null)
    }

    private fun initNextTtsCandidate(
        candidates: List<String?>,
        index: Int,
        gen: Int,
        fallbackBoundEngine: TextToSpeech?
    ) {
        val mainHandler = Handler(Looper.getMainLooper())
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post {
                if (gen != ttsInitGeneration) {
                    safeShutdownTts(fallbackBoundEngine)
                    return@post
                }
                initNextTtsCandidate(candidates, index, gen, fallbackBoundEngine)
            }
            return
        }
        if (gen != ttsInitGeneration) {
            safeShutdownTts(fallbackBoundEngine)
            return
        }
        ttsFallbackCandidate = fallbackBoundEngine
        if (index >= candidates.size) {
            if (fallbackBoundEngine != null) {
                finishTtsInitSuccess(fallbackBoundEngine)
                return
            }
            ttsPendingCandidate = null
            ttsFallbackCandidate = null
            ttsInitializing = false
            ttsReady = false
            ttsChineseSupported = false
            tts = null
            val queued = pendingSpeak
            pendingSpeak = null
            queued?.second?.resolve(JSObject().put("ok", false))
            return
        }
        val candidatePkg = candidates[index]
        val appContext = activity.applicationContext
        val box = arrayOfNulls<TextToSpeech>(1)
        var candidateSettled = false
        val advance = { nextFallback: TextToSpeech? ->
            if (!candidateSettled) {
                candidateSettled = true
                if (ttsPendingCandidate === box[0] && box[0] !== nextFallback) {
                    ttsPendingCandidate = null
                }
                initNextTtsCandidate(candidates, index + 1, gen, nextFallback)
            }
        }
        val watchdog = Runnable {
            val hung = box[0]
            if (candidateSettled || gen != ttsInitGeneration) {
                if (hung != null && hung !== tts && (gen != ttsInitGeneration || hung !== fallbackBoundEngine)) {
                    safeShutdownTts(hung)
                }
                if (gen != ttsInitGeneration && fallbackBoundEngine != null && fallbackBoundEngine !== tts) {
                    safeShutdownTts(fallbackBoundEngine)
                }
                return@Runnable
            }
            candidateSettled = true
            safeShutdownTts(hung)
            initNextTtsCandidate(candidates, index + 1, gen, fallbackBoundEngine)
        }
        mainHandler.postDelayed(watchdog, 3500L)
        val listener = TextToSpeech.OnInitListener { status ->
            mainHandler.post {
                mainHandler.removeCallbacks(watchdog)
                val engine = box[0]
                if (candidateSettled || gen != ttsInitGeneration) {
                    if (engine != null && engine !== tts && (gen != ttsInitGeneration || engine !== fallbackBoundEngine)) {
                        safeShutdownTts(engine)
                    }
                    if (gen != ttsInitGeneration && fallbackBoundEngine != null && fallbackBoundEngine !== engine && fallbackBoundEngine !== tts) {
                        safeShutdownTts(fallbackBoundEngine)
                    }
                    return@post
                }
                if (status == TextToSpeech.SUCCESS && engine != null) {
                    when (probeChineseSupport(engine)) {
                        ChineseSupport.SUPPORTED -> {
                            candidateSettled = true
                            if (fallbackBoundEngine != null && fallbackBoundEngine !== engine) {
                                safeShutdownTts(fallbackBoundEngine)
                            }
                            finishTtsInitSuccess(engine)
                            return@post
                        }
                        ChineseSupport.UNKNOWN_CUSTOM_ENGINE -> {
                            if (fallbackBoundEngine == null) {
                                advance(engine)
                            } else {
                                safeShutdownTts(engine)
                                advance(fallbackBoundEngine)
                            }
                        }
                        ChineseSupport.MISSING_OR_FOREIGN_ONLY -> {
                            safeShutdownTts(engine)
                            advance(fallbackBoundEngine)
                        }
                    }
                } else {
                    safeShutdownTts(engine)
                    advance(fallbackBoundEngine)
                }
            }
        }
        try {
            val created = if (candidatePkg != null) {
                TextToSpeech(appContext, listener, candidatePkg)
            } else {
                TextToSpeech(appContext, listener)
            }
            box[0] = created
            ttsPendingCandidate = created
            if (gen != ttsInitGeneration) {
                mainHandler.removeCallbacks(watchdog)
                safeShutdownTts(created)
                safeShutdownTts(fallbackBoundEngine)
            }
        } catch (_: Throwable) {
            mainHandler.removeCallbacks(watchdog)
            advance(fallbackBoundEngine)
        }
    }

    private enum class ChineseSupport {
        SUPPORTED,
        UNKNOWN_CUSTOM_ENGINE,
        MISSING_OR_FOREIGN_ONLY
    }

    private fun configureTtsLanguage(engine: TextToSpeech): Boolean =
        probeChineseSupport(engine) == ChineseSupport.SUPPORTED

    private fun probeChineseSupport(engine: TextToSpeech): ChineseSupport {
        val candidates = listOf(
            Locale.SIMPLIFIED_CHINESE,
            Locale.CHINA,
            Locale.forLanguageTag("zh-CN"),
            Locale.TAIWAN,
            Locale.TRADITIONAL_CHINESE,
            Locale.forLanguageTag("zh-HK"),
            Locale.forLanguageTag("zh")
        )
        var sawMissingData = false
        for (locale in candidates) {
            try {
                val avail = engine.isLanguageAvailable(locale)
                if (avail >= TextToSpeech.LANG_AVAILABLE) {
                    val result = engine.setLanguage(locale)
                    if (result >= TextToSpeech.LANG_AVAILABLE) {
                        return ChineseSupport.SUPPORTED
                    }
                } else if (avail == TextToSpeech.LANG_MISSING_DATA) {
                    sawMissingData = true
                }
            } catch (_: Throwable) {
                // Try the next Chinese locale candidate if an OEM engine throws.
            }
        }
        for (locale in listOf(Locale.SIMPLIFIED_CHINESE, Locale.CHINA, Locale.getDefault())) {
            try {
                val res = engine.setLanguage(locale)
                if (res >= TextToSpeech.LANG_AVAILABLE) {
                    return ChineseSupport.SUPPORTED
                } else if (res == TextToSpeech.LANG_MISSING_DATA) {
                    sawMissingData = true
                }
            } catch (_: Throwable) {
                // Ignore OEM engines that do not implement setLanguage metadata.
            }
        }
        if (sawMissingData) {
            return ChineseSupport.MISSING_OR_FOREIGN_ONLY
        }
        val currentLang = try {
            (engine.voice?.locale ?: @Suppress("DEPRECATION") engine.language)?.language?.lowercase().orEmpty()
        } catch (_: Throwable) {
            ""
        }
        if (currentLang.isNotEmpty() && !currentLang.startsWith("zh")) {
            return ChineseSupport.MISSING_OR_FOREIGN_ONLY
        }
        return ChineseSupport.UNKNOWN_CUSTOM_ENGINE
    }

    private fun appDetailsIntent(): Intent =
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${activity.packageName}"))

    /** Wraps every startActivity in try/catch + FLAG_ACTIVITY_NEW_TASK so no OEM ROM can crash. */
    private fun startSafely(intents: List<Intent>): Boolean {
        for (candidate in intents) {
            try {
                activity.startActivity(Intent(candidate).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                return true
            } catch (_: Throwable) {
                // Try the next fallback screen on custom ROMs.
            }
        }
        return false
    }

    private fun startSafely(vararg intents: Intent): Boolean = startSafely(intents.toList())

    private fun openTarget(target: String) {
        when (target) {
            "notifications" -> {
                val list = ArrayList<Intent>()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    list.add(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName))
                }
                list.add(
                    Intent("android.settings.APP_NOTIFICATION_SETTINGS")
                        .putExtra("app_package", activity.packageName)
                        .putExtra("app_uid", activity.applicationInfo.uid)
                )
                list.add(appDetailsIntent())
                list.add(Intent(Settings.ACTION_SETTINGS))
                startSafely(list)
            }
            "channel_done", "channel_failed" -> {
                val issue = target == "channel_failed"
                // Ensure story_done / story_failed exists before opening its channel settings.
                val channelId = GenerationService.ensureChannel(activity, issue = issue, sound = true)
                val list = ArrayList<Intent>()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    list.add(
                        Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
                            .putExtra(Settings.EXTRA_CHANNEL_ID, channelId)
                    )
                    list.add(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName))
                }
                list.add(appDetailsIntent())
                list.add(Intent(Settings.ACTION_SETTINGS))
                startSafely(list)
            }
            "battery" -> {
                startSafely(
                    Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${activity.packageName}")),
                    Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
                    appDetailsIntent(),
                    Intent(Settings.ACTION_SETTINGS)
                )
            }
            "autostart" -> {
                val oem = RomCompat.detectOem()
                val intents = RomCompat.autostartComponents(oem)
                    .map { component -> Intent().setComponent(component) } +
                    listOf(appDetailsIntent(), Intent(Settings.ACTION_SETTINGS))
                startSafely(intents)
            }
            "tts" -> {
                startSafely(
                    Intent("com.android.settings.TTS_SETTINGS"),
                    Intent(TextToSpeech.Engine.ACTION_INSTALL_TTS_DATA),
                    Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS),
                    Intent(Settings.ACTION_SETTINGS)
                )
            }
            else -> {
                startSafely(appDetailsIntent(), Intent(Settings.ACTION_SETTINGS))
            }
        }
    }

    @Command
    fun story_committed(invoke: Invoke) {
        val args = invoke.parseArgs(CompletionArgs::class.java)
        val id = args.completionId
        if (id.isBlank() || id.length > 256) { invoke.reject("invalid completion id"); return }
        GenerationService.storyCommitted(activity, id, args.worldId.take(128), args.title.take(60), args.excerpt.take(120))
        invoke.resolve()
    }

    @Command
    fun story_failed(invoke: Invoke) {
        val args = invoke.parseArgs(FailedArgs::class.java)
        GenerationService.storyIssue(
            activity,
            args.worldId.take(128),
            args.title.take(60),
            args.status.take(32),
            args.line.take(120),
            args.runId.take(160)
        )
        invoke.resolve()
    }

    @Command
    fun background_status(invoke: Invoke) {
        val power = activity.getSystemService(PowerManager::class.java)
        val ignoring = power?.isIgnoringBatteryOptimizations(activity.packageName) ?: false
        val oem = RomCompat.detectOem()
        invoke.resolve(
            JSObject()
                .put("ignoringBattery", ignoring)
                .put("xiaomi", oem == "xiaomi")
                .put("oem", oem)
        )
    }

    @Command
    fun request_battery_exemption(invoke: Invoke) {
        openTarget("battery")
        invoke.resolve()
    }

    @Command
    fun open_autostart_settings(invoke: Invoke) {
        openTarget("autostart")
        invoke.resolve()
    }

    @Command
    fun open_system_settings(invoke: Invoke) {
        val target = try { invoke.parseArgs(SettingsTargetArgs::class.java).target } catch (_: Exception) { "app" }
        openTarget(target)
        invoke.resolve()
    }

    @Command
    fun set_notify_prefs(invoke: Invoke) {
        val args = invoke.parseArgs(NotifyPrefsArgs::class.java)
        GenerationService.prefs(activity).edit()
            .putBoolean(GenerationService.PREF_PROGRESS, args.progress)
            .putBoolean(GenerationService.PREF_EXCERPT, args.excerpt)
            .putBoolean(GenerationService.PREF_LOCKSCREEN, args.lockscreen)
            .putBoolean(GenerationService.PREF_SOUND, args.sound)
            .apply()
        invoke.resolve()
    }

    @Command
    fun reminder_status(invoke: Invoke) {
        val (sound, audible) = GenerationService.reminderAudible(activity)
        invoke.resolve(JSObject().put("sound", sound).put("audible", audible))
    }

    @Command
    fun test_reminder(invoke: Invoke) {
        GenerationService.testReminder(activity)
        invoke.resolve()
    }

    @Command
    fun open_reminder_settings(invoke: Invoke) {
        val channelId = GenerationService.mutedReminderChannel(activity)
        val list = ArrayList<Intent>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            list.add(
                Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
                    .putExtra(Settings.EXTRA_CHANNEL_ID, channelId)
            )
            list.add(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName))
        }
        list.add(appDetailsIntent())
        list.add(Intent(Settings.ACTION_SETTINGS))
        startSafely(list)
        invoke.resolve()
    }

    @Command
    fun take_launch_target(invoke: Invoke) {
        val target = LaunchTarget.take()
        invoke.resolve(JSObject().put("worldId", target?.worldId).put("action", target?.action).put("runId", target?.runId))
    }

    @Command
    fun set_keep_awake(invoke: Invoke) {
        val enabled = invoke.parseArgs(AwakeArgs::class.java).enabled
        activity.runOnUiThread {
            if (enabled) activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            invoke.resolve()
        }
    }

    @Command
    fun set_volume_page_turn(invoke: Invoke) {
        val args = invoke.parseArgs(VolumeTurnArgs::class.java)
        MainActivity.volumePageTurnActive = args.enabled
        invoke.resolve()
    }

    @Command
    fun tts_speak(invoke: Invoke) {
        val args = invoke.parseArgs(TtsSpeakArgs::class.java)
        if (args.utteranceId.isBlank() || args.text.isBlank()) {
            invoke.resolve(JSObject().put("ok", false))
            return
        }
        activity.runOnUiThread {
            val existing = tts
            if (existing != null && ttsReady) {
                performSpeak(existing, args, invoke, allowRebindOnDeadService = true)
                return@runOnUiThread
            }

            pendingSpeak?.second?.resolve(JSObject().put("ok", false))
            pendingSpeak = args to invoke
            startTtsInit()
        }
    }

    @Command
    fun tts_stop(invoke: Invoke) {
        activity.runOnUiThread {
            val queued = pendingSpeak
            pendingSpeak = null
            queued?.second?.resolve(JSObject().put("ok", false))
            try {
                tts?.stop()
            } catch (_: Throwable) {
                // Ignore if system TTS engine is unavailable or disconnected.
            }
            invoke.resolve(JSObject())
        }
    }

    @Command
    fun request_notification_permission(invoke: Invoke) {
        if (Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED) {
            invoke.resolve(JSObject().put("granted", enabled()))
        } else {
            requestPermissionForAlias("notifications", invoke, "notificationResult")
        }
    }

    @PermissionCallback
    fun notificationResult(invoke: Invoke) {
        invoke.resolve(JSObject().put("granted", enabled()))
    }

    /** Returns granted, enabled, oem, channelImportance, canFloat, and reminderAudible. */
    @Command
    fun notification_status(invoke: Invoke) {
        val granted = Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED
        val snap = GenerationService.statusSnapshot(activity)
        val oem = RomCompat.detectOem()
        invoke.resolve(
            JSObject()
                .put("granted", granted)
                .put("enabled", granted && snap.appEnabled)
                .put("oem", oem)
                .put("channelImportance", snap.channelImportance)
                .put("canFloat", granted && snap.canFloat)
                .put("reminderAudible", granted && snap.audible)
        )
    }

    @Command
    fun open_notification_settings(invoke: Invoke) {
        openTarget("notifications")
        invoke.resolve()
    }

    @Command
    fun open_app_settings(invoke: Invoke) {
        openTarget("app")
        invoke.resolve()
    }

    @Command
    fun open_url(invoke: Invoke) {
        val args = invoke.parseArgs(UrlArgs::class.java)
        val url = args.url ?: ""
        if (!url.startsWith("https://")) { invoke.reject("only https links"); return }
        if (startSafely(Intent(Intent.ACTION_VIEW, Uri.parse(url)))) {
            invoke.resolve()
        } else {
            invoke.reject("no browser")
        }
    }

    @Command
    fun set_system_bars(invoke: Invoke) {
        val args = invoke.parseArgs(SystemBarsArgs::class.java)
        val color = try {
            Color.parseColor(args.background ?: "")
        } catch (error: IllegalArgumentException) {
            invoke.reject("bad colour"); return
        }
        activity.runOnUiThread {
            SystemBars.apply(activity, color, args.dark)
            SystemBars.remember(activity, color, args.dark)
            invoke.resolve()
        }
    }

    @Command
    fun haptic(invoke: Invoke) {
        activity.runOnUiThread {
            val done = activity.window.decorView.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
            invoke.resolve(JSObject().put("done", done))
        }
    }

    override fun onDestroy(activity: AppCompatActivity) {
        if (activity !== this.activity) return
        ttsInitGeneration += 1
        val queued = pendingSpeak
        pendingSpeak = null
        queued?.second?.resolve(JSObject().put("ok", false))
        val activeEngine = tts
        val pendingCandidate = ttsPendingCandidate
        val fallbackCandidate = ttsFallbackCandidate
        tts = null
        ttsPendingCandidate = null
        ttsFallbackCandidate = null
        ttsReady = false
        ttsChineseSupported = false
        ttsInitializing = false
        safeShutdownTts(activeEngine)
        if (pendingCandidate !== activeEngine) safeShutdownTts(pendingCandidate)
        if (fallbackCandidate !== activeEngine && fallbackCandidate !== pendingCandidate) {
            safeShutdownTts(fallbackCandidate)
        }
    }

    private fun enabled(): Boolean = activity.getSystemService(NotificationManager::class.java)?.areNotificationsEnabled() ?: true
}
