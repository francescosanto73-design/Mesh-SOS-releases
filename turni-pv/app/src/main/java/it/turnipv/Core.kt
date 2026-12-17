package it.turnipv

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/** Impostazioni salvate sul telefono. */
class Prefs(ctx: Context) {
    private val sp = ctx.getSharedPreferences("turnipv", Context.MODE_PRIVATE)

    var server: String
        // Il server (Cloudflare) e solo in HTTPS: un vecchio indirizzo http:// viene portato a https://.
        // Se non e mai stato impostato, vale quello inserito nell'app alla compilazione.
        get() = (sp.getString("server", "") ?: "").ifEmpty { normalizeServer(BuildConfig.DEFAULT_SERVER) }
            .replaceFirst(Regex("^http://"), "https://")
        set(v) = sp.edit().putString("server", normalizeServer(v)).apply()
    var code: String
        get() = sp.getString("code", "") ?: ""
        set(v) = sp.edit().putString("code", v.trim()).apply()
    var me: String
        get() = sp.getString("me", "") ?: ""
        set(v) = sp.edit().putString("me", v).apply()
    var seen: Set<String>
        get() = sp.getStringSet("seen", emptySet()) ?: emptySet()
        set(v) = sp.edit().putStringSet("seen", v).apply()
    var seenInitialized: Boolean
        get() = sp.getBoolean("seen_init", false)
        set(v) = sp.edit().putBoolean("seen_init", v).apply()
    /** Id dell'ultima novita gia vista/notificata (-1: mai controllato). */
    var lastEvent: Long
        get() = sp.getLong("last_event", -1L)
        set(v) = sp.edit().putLong("last_event", v).apply()
    /** Id dell'ultimo messaggio di chat gia visto/notificato (-1: mai controllato). */
    var lastChat: Long
        get() = sp.getLong("last_chat", -1L)
        set(v) = sp.edit().putLong("last_chat", v).apply()
    /** Argomento Firebase a cui il telefono e iscritto. */
    var pushTopic: String
        get() = sp.getString("push_topic", "") ?: ""
        set(v) = sp.edit().putString("push_topic", v).apply()
    var reminded: Set<String>
        get() = sp.getStringSet("reminded", emptySet()) ?: emptySet()
        set(v) = sp.edit().putStringSet("reminded", v).apply()
    var notifiedUpdate: Int
        get() = sp.getInt("notified_update", 0)
        set(v) = sp.edit().putInt("notified_update", v).apply()

    val configured get() = server.isNotEmpty() && code.isNotEmpty()

    companion object {
        fun normalizeServer(raw: String): String {
            var s = raw.trim().trimEnd('/')
            if (s.startsWith("http://")) s = "https://" + s.removePrefix("http://")
            if (s.isNotEmpty() && !s.startsWith("https://")) s = "https://$s"
            return s
        }
    }
}

/** Chiamate HTTPS al server Turni PV (Cloudflare Workers). */
object Api {
    data class Resp(val status: Int, val body: String)

    fun call(prefs: Prefs, method: String, path: String, body: String? = null): Resp {
        if (prefs.server.isEmpty()) return Resp(0, """{"error":"Server non configurato"}""")
        val conn = URL(prefs.server + path).openConnection() as HttpURLConnection
        return try {
            conn.requestMethod = method
            conn.connectTimeout = 10_000
            conn.readTimeout = 15_000
            conn.setRequestProperty("X-Turni-Code", prefs.code)
            conn.setRequestProperty("Accept", "application/json")
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val status = conn.responseCode
            val stream = if (status >= 400) conn.errorStream else conn.inputStream
            Resp(status, stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: "")
        } catch (e: Exception) {
            Resp(0, JSONObject().put("error", "Server non raggiungibile").toString())
        } finally {
            conn.disconnect()
        }
    }
}

/** Info su una versione pubblicata sul server (file /app/version.json). */
data class UpdateInfo(val versionCode: Int, val versionName: String, val apk: String, val sha256: String, val notes: String) {
    fun toJson(): String = JSONObject()
        .put("versionCode", versionCode).put("versionName", versionName)
        .put("apk", apk).put("notes", notes).toString()
}

object Updater {
    private val SAFE = Regex("[A-Za-z0-9._-]+\\.apk")
    private val HEX = Regex("[0-9a-f]{64}")

    /** Restituisce la versione disponibile se piu nuova di quella installata, altrimenti null. */
    fun check(ctx: Context, prefs: Prefs): UpdateInfo? {
        val r = Api.call(prefs, "GET", "/app/version.json")
        if (r.status != 200) return null
        return try {
            val j = JSONObject(r.body)
            val info = UpdateInfo(j.getInt("versionCode"), j.optString("versionName"),
                j.getString("apk"), j.getString("sha256"), j.optString("notes"))
            if (!SAFE.matches(info.apk) || !HEX.matches(info.sha256)) return null
            if (info.versionCode > installedVersion(ctx)) info else null
        } catch (e: Exception) { null }
    }

    fun installedVersion(ctx: Context): Int {
        val pi = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
        return if (Build.VERSION.SDK_INT >= 28) pi.longVersionCode.toInt() else @Suppress("DEPRECATION") pi.versionCode
    }

    /** Scarica l'APK e ne controlla l'hash; restituisce il file pronto da installare. */
    fun download(ctx: Context, prefs: Prefs, info: UpdateInfo, progress: (String) -> Unit): File {
        val dir = File(ctx.cacheDir, "update").apply { mkdirs(); listFiles()?.forEach { it.delete() } }
        val file = File(dir, info.apk)
        val conn = URL(prefs.server + "/app/" + info.apk).openConnection() as HttpURLConnection
        conn.connectTimeout = 10_000
        conn.readTimeout = 60_000
        try {
            if (conn.responseCode != 200) throw IllegalStateException("Download non riuscito (${conn.responseCode})")
            val total = conn.contentLengthLong
            val md = MessageDigest.getInstance("SHA-256")
            conn.inputStream.use { input ->
                file.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    var done = 0L
                    var lastPct = -1
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        md.update(buf, 0, n)
                        done += n
                        if (total > 0) {
                            val pct = (done * 100 / total).toInt()
                            if (pct != lastPct && pct % 5 == 0) { lastPct = pct; progress("Scarico l'aggiornamento… $pct%") }
                        }
                    }
                }
            }
            val hex = md.digest().joinToString("") { "%02x".format(it) }
            if (hex != info.sha256) { file.delete(); throw IllegalStateException("File scaricato danneggiato, riprova") }
        } finally {
            conn.disconnect()
        }
        return file
    }
}

object Notifier {
    const val CH_CAMBI = "cambi"
    const val CH_UPDATE = "aggiornamenti"
    const val CH_PROMEMORIA = "promemoria"
    const val CH_CHAT = "chat"

    fun createChannels(ctx: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_CAMBI, "Cambi turno", NotificationManager.IMPORTANCE_DEFAULT))
        nm.createNotificationChannel(NotificationChannel(CH_UPDATE, "Aggiornamenti app", NotificationManager.IMPORTANCE_LOW))
        nm.createNotificationChannel(NotificationChannel(CH_PROMEMORIA, "Promemoria turni", NotificationManager.IMPORTANCE_DEFAULT))
        nm.createNotificationChannel(NotificationChannel(CH_CHAT, "Chat", NotificationManager.IMPORTANCE_DEFAULT))
    }

    fun show(ctx: Context, channel: String, id: Int, title: String, text: String) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        val open = PendingIntent.getActivity(
            ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val n = NotificationCompat.Builder(ctx, channel)
            .setSmallIcon(android.R.drawable.ic_menu_my_calendar)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        try { NotificationManagerCompat.from(ctx).notify(id, n) } catch (_: SecurityException) {}
    }
}
