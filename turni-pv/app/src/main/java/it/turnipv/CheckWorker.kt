package it.turnipv

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONObject
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.temporal.ChronoUnit
import java.util.concurrent.TimeUnit

/**
 * Controllo in background (circa ogni 15 minuti, quando c'e rete):
 *  - ogni novita fatta da un altro (richieste col commento, cambi accettati,
 *    turni infrasettimanali aggiunti/presi/assegnati, sequenza)  -> notifica
 *  - nuova versione dell'app sul server     -> notifica
 *  - promemoria dei miei turni, 2 giorni prima (dalle 9 del mattino)
 */
class CheckWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {

    override fun doWork(): Result {
        val prefs = Prefs(applicationContext)
        if (!prefs.configured) return Result.success()
        Push.init(applicationContext)
        val state = fetchState(prefs)
        if (state != null) {
            checkEvents(applicationContext, prefs, state)
            checkChat(applicationContext, prefs, state)
            checkReminders(applicationContext, prefs, state, LocalDateTime.now())
        }
        Updater.check(applicationContext, prefs)?.let { u ->
            if (u.versionCode != prefs.notifiedUpdate) {
                prefs.notifiedUpdate = u.versionCode
                Notifier.show(applicationContext, Notifier.CH_UPDATE, 2,
                    "Turni PV: nuova versione ${u.versionName}", "Apri l'app e tocca \"Aggiorna\".")
            }
        }
        return Result.success()
    }

    companion object {
        fun schedule(ctx: Context) {
            val req = PeriodicWorkRequestBuilder<CheckWorker>(15, TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(ctx).enqueueUniquePeriodicWork("check", ExistingPeriodicWorkPolicy.KEEP, req)
        }

        /** Novita del registro del server: (id, autore, testo), dalla piu vecchia.
         *  Con "me" aggiunge gli avvisi personali destinati a me (es. richiesta di restituzione di un turno). */
        fun eventsOf(state: JSONObject, me: String? = null): List<Triple<Long, String, String>> {
            val out = mutableListOf<Triple<Long, String, String>>()
            state.optJSONArray("eventi")?.let { arr ->
                for (i in 0 until arr.length()) arr.getJSONObject(i).let { out += Triple(it.optLong("id"), it.optString("autore"), it.optString("testo")) }
            }
            state.optJSONArray("avvisi")?.let { arr ->
                for (i in 0 until arr.length()) arr.getJSONObject(i).let {
                    if (me == null || (me.isNotEmpty() && it.optString("per") == me)) out += Triple(it.optLong("id"), it.optString("autore"), it.optString("testo"))
                }
            }
            return out.sortedBy { it.first }
        }

        fun maxEvent(state: JSONObject): Long = eventsOf(state).maxOfOrNull { it.first } ?: 0L

        const val GIORNI_PRIMA = 2L
        const val ORA_PROMEMORIA = 9
        private val MESI = listOf("gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic")
        private val GIORNI = listOf("lun", "mar", "mer", "gio", "ven", "sab", "dom")

        fun fetchState(prefs: Prefs): JSONObject? {
            val r = Api.call(prefs, "GET", "/api/state")
            if (r.status != 200) return null
            return try { JSONObject(r.body) } catch (e: Exception) { null }
        }

        private fun fmt(d: LocalDate) = "${GIORNI[d.dayOfWeek.value - 1]} ${d.dayOfMonth} ${MESI[d.monthValue - 1]}"

        /** Promemoria da mostrare adesso: chiave "rem:<d1>:<persona>", titolo, testo. */
        fun remindersOf(state: JSONObject, me: String, now: LocalDateTime): List<Triple<String, String, String>> {
            val out = mutableListOf<Triple<String, String, String>>()
            if (me.isEmpty()) return out
            val turni = state.optJSONArray("turni") ?: return out
            val overrides = state.optJSONObject("overrides")
            val today = now.toLocalDate()
            for (i in 0 until turni.length()) {
                val t = turni.getJSONObject(i)
                val id = t.optString("id").ifEmpty { t.optString("d1") }
                val holder = overrides?.optJSONObject(id)?.optString("newHolder")?.takeIf { it.isNotEmpty() }
                    ?: t.optString("cam").ifEmpty { t.optString("tit") }
                if (holder != me) continue
                val d1 = try { LocalDate.parse(t.optString("d1")) } catch (e: Exception) { continue }
                val d2 = try { LocalDate.parse(t.optString("d2")) } catch (e: Exception) { d1 }
                if (today.isAfter(d1)) continue
                if (now.isBefore(d1.minusDays(GIORNI_PRIMA).atTime(ORA_PROMEMORIA, 0))) continue
                val quando = when (ChronoUnit.DAYS.between(today, d1)) {
                    0L -> "Oggi"; 1L -> "Domani"; 2L -> "Dopodomani"; else -> "Tra ${ChronoUnit.DAYS.between(today, d1)} giorni"
                }
                val periodo = if (d2 == d1) fmt(d1) else "${fmt(d1)} – ${fmt(d2)}"
                out += Triple("rem:$id:$me", "$quando sei di turno",
                    "Turno${when (t.optString("tipo")) { "festivo" -> " festivo"; "infrasettimanale" -> " infrasettimanale"; else -> "" }}: $periodo.${if (t.optBoolean("proposta")) " (Turno ancora in proposta.)" else ""}")
            }
            return out
        }

        fun checkReminders(ctx: Context, prefs: Prefs, state: JSONObject, now: LocalDateTime) {
            val due = remindersOf(state, prefs.me, now)
            val done = prefs.reminded.toMutableSet()
            for ((key, title, text) in due) {
                if (key in done) continue
                done += key
                Notifier.show(ctx, Notifier.CH_PROMEMORIA, key.hashCode(), title, text)
            }
            // Dimentica i promemoria dei turni gia passati.
            val today = now.toLocalDate()
            prefs.reminded = done.filter { k ->
                val d = k.split(":").getOrNull(1)?.removePrefix("x")?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
                d == null || !d.isBefore(today.minusDays(1))
            }.toSet()
        }

        /** Notifica di una novita (stesso id = stessa notifica, cosi push e controllo periodico non la duplicano). */
        fun notifyEvent(ctx: Context, prefs: Prefs, id: Long, autore: String, testo: String) {
            val me = prefs.me
            if (me.isNotEmpty() && autore == me) return
            val title = if (me.isNotEmpty() && testo.contains(me)) "Turni PV – ti riguarda" else "Turni PV"
            Notifier.show(ctx, Notifier.CH_CAMBI, ("ev:$id").hashCode(), title, testo)
        }

        /** Messaggio della chat di gruppo (non i miei). */
        fun notifyChat(ctx: Context, prefs: Prefs, id: Long, autore: String, testo: String) {
            if (testo.isEmpty() || (prefs.me.isNotEmpty() && autore == prefs.me)) return
            Notifier.show(ctx, Notifier.CH_CHAT, ("chat:$id").hashCode(), "Chat – $autore", testo)
        }

        fun maxChat(state: JSONObject): Long {
            val arr = state.optJSONArray("chat") ?: return 0L
            return (0 until arr.length()).maxOfOrNull { arr.getJSONObject(it).optLong("id") } ?: 0L
        }

        fun checkChat(ctx: Context, prefs: Prefs, state: JSONObject) {
            val arr = state.optJSONArray("chat") ?: return
            val max = maxChat(state)
            val last = prefs.lastChat
            if (last < 0) { prefs.lastChat = max; return }
            val nuovi = (0 until arr.length()).map { arr.getJSONObject(it) }
                .filter { it.optLong("id") > last && (prefs.me.isEmpty() || it.optString("autore") != prefs.me) }
            if (nuovi.size > 4) {
                Notifier.show(ctx, Notifier.CH_CHAT, 7002, "Chat: ${nuovi.size} nuovi messaggi",
                    nuovi.takeLast(4).joinToString("\n") { it.optString("autore") + ": " + it.optString("testo") })
            } else for (m in nuovi) notifyChat(ctx, prefs, m.optLong("id"), m.optString("autore"), m.optString("testo"))
            if (max > last) prefs.lastChat = max
        }

        /** Ogni cambiamento fatto da un altro (richieste, cambi, turni infrasettimanali, sequenza) -> notifica. */
        fun checkEvents(ctx: Context, prefs: Prefs, state: JSONObject) {
            if (!state.has("eventi")) return
            val all = eventsOf(state, prefs.me)
            val max = maxEvent(state)
            val last = prefs.lastEvent
            if (last < 0) { prefs.lastEvent = max; return } // prima volta: niente storico
            val me = prefs.me
            val nuove = all.filter { it.first > last && (me.isEmpty() || it.second != me) }
            if (nuove.size > 4) {
                Notifier.show(ctx, Notifier.CH_CAMBI, 7001, "Turni PV: ${nuove.size} novità",
                    nuove.takeLast(4).joinToString("\n") { it.third })
            } else for ((id, autore, testo) in nuove) notifyEvent(ctx, prefs, id, autore, testo)
            if (max > last) prefs.lastEvent = max
        }
    }
}
