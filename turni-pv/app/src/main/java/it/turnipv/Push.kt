package it.turnipv

import android.content.Context
import android.util.Log
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.security.MessageDigest

/**
 * Notifiche istantanee con Firebase Cloud Messaging.
 * Il server manda ogni novita all'argomento del gruppo ("turni_" + impronta del codice gruppo):
 * il telefono si iscrive a quell'argomento e mostra la notifica, se la novita non e sua.
 * Se l'app e stata compilata senza la configurazione Firebase, non fa nulla (resta il controllo ogni ~15 minuti).
 */
object Push {
    private const val TAG = "TurniPush"

    val available get() = BuildConfig.FCM_APP_ID.isNotEmpty()

    fun topicFor(code: String): String {
        val h = MessageDigest.getInstance("SHA-256").digest(code.trim().toByteArray(Charsets.UTF_8))
        return "turni_" + h.joinToString("") { "%02x".format(it) }.take(20)
    }

    private fun app(ctx: Context): FirebaseApp? {
        if (!available) return null
        FirebaseApp.getApps(ctx).firstOrNull()?.let { return it }
        return try {
            FirebaseApp.initializeApp(ctx, FirebaseOptions.Builder()
                .setApplicationId(BuildConfig.FCM_APP_ID)
                .setApiKey(BuildConfig.FCM_API_KEY)
                .setProjectId(BuildConfig.FCM_PROJECT_ID)
                .setGcmSenderId(BuildConfig.FCM_SENDER_ID)
                .build())
        } catch (e: Exception) { Log.w(TAG, "init", e); null }
    }

    /** Iscrive il telefono all'argomento del gruppo (e lo toglie dal vecchio, se il codice e cambiato). */
    fun init(ctx: Context) {
        val prefs = Prefs(ctx)
        if (!prefs.configured || app(ctx) == null) return
        val topic = topicFor(prefs.code)
        val fm = FirebaseMessaging.getInstance()
        val old = prefs.pushTopic
        if (old.isNotEmpty() && old != topic) fm.unsubscribeFromTopic(old)
        fm.subscribeToTopic(topic).addOnCompleteListener { t ->
            if (t.isSuccessful) prefs.pushTopic = topic else Log.w(TAG, "subscribe", t.exception)
        }
    }
}

class PushService : FirebaseMessagingService() {
    override fun onMessageReceived(msg: RemoteMessage) {
        val d = msg.data
        val prefs = Prefs(applicationContext)
        if (d["tipo"] == "chat") {
            if (d["topic"] != null && d["topic"] != Push.topicFor(prefs.code)) return
            val id = d["id"]?.toLongOrNull() ?: return
            if (id <= prefs.lastChat) return
            Notifier.createChannels(applicationContext)
            CheckWorker.notifyChat(applicationContext, prefs, id, d["autore"].orEmpty(), d["chat"].orEmpty())
            prefs.lastChat = id
            return
        }
        // Avviso personale: solo per il destinatario (gli altri telefoni lo ignorano).
        val per = d["per"].orEmpty()
        if (per.isNotEmpty() && per != prefs.me) return
        val testo = d["testo"].orEmpty().ifEmpty { if (per.isNotEmpty()) d["testo_per"].orEmpty() else "" }
        if (testo.isEmpty()) return
        val id = d["id"]?.toLongOrNull() ?: 0L
        if (d["topic"] != null && d["topic"] != Push.topicFor(prefs.code)) return
        if (id in 1..prefs.lastEvent) return // gia vista (o gia notificata dal controllo periodico)
        Notifier.createChannels(applicationContext)
        CheckWorker.notifyEvent(applicationContext, prefs, id, d["autore"].orEmpty(), testo)
        if (id > prefs.lastEvent) prefs.lastEvent = id
    }

    override fun onNewToken(token: String) { Push.init(applicationContext) }
}
