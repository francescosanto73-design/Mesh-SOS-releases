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
 *  - nuove richieste di cambio degli altri -> notifica (con il commento)
 *  - qualcuno ha preso un mio turno         -> notifica
 *  - nuova versione dell'app sul server     -> notifica
 *  - promemoria dei miei turni, 2 giorni prima (dalle 9 del mattino)
 */
class CheckWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {

    override fun doWork(): Result {
        val prefs = Prefs(applicationContext)
        if (!prefs.configured) return Result.success()
        val state = fetchState(prefs)
        if (state != null) {
            checkRequests(applicationContext, prefs, state)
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

        /** Chiavi degli eventi da notificare: "open:<id>" e "acc:<id>". */
        fun eventsOf(state: JSONObject, me: String): List<Triple<String, String, String>> {
            val out = mutableListOf<Triple<String, String, String>>()
            val reqs = state.optJSONArray("requests") ?: return out
            for (i in 0 until reqs.length()) {
                val q = reqs.getJSONObject(i)
                val id = q.getString("id")
                val from = q.optString("from")
                val label = q.optString("shift_label")
                val nota = q.optString("nota").takeIf { it.isNotBlank() }?.let { " \u201C$it\u201D" } ?: ""
                when (q.optString("status")) {
                    "open" -> if (from != me) out += Triple("open:$id", "Richiesta di cambio",
                        "$from cede il turno del $label.$nota Apri l'app se puoi prenderlo tu.")
                    "accepted" -> if (from == me && me.isNotEmpty()) out += Triple("acc:$id", "Cambio accettato",
                        "${q.optString("accepted_by")} ha preso il tuo turno del $label.")
                }
            }
            return out
        }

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
                val id = t.optString("d1")
                val holder = overrides?.optJSONObject(id)?.optString("newHolder")?.takeIf { it.isNotEmpty() }
                    ?: t.optString("cam").ifEmpty { t.optString("tit") }
                if (holder != me) continue
                val d1 = try { LocalDate.parse(id) } catch (e: Exception) { continue }
                val d2 = try { LocalDate.parse(t.optString("d2")) } catch (e: Exception) { d1 }
                if (today.isAfter(d1)) continue
                if (now.isBefore(d1.minusDays(GIORNI_PRIMA).atTime(ORA_PROMEMORIA, 0))) continue
                val quando = when (ChronoUnit.DAYS.between(today, d1)) {
                    0L -> "Oggi"; 1L -> "Domani"; 2L -> "Dopodomani"; else -> "Tra ${ChronoUnit.DAYS.between(today, d1)} giorni"
                }
                val periodo = if (d2 == d1) fmt(d1) else "${fmt(d1)} – ${fmt(d2)}"
                out += Triple("rem:$id:$me", "$quando sei di turno",
                    "Turno${if (t.optString("tipo") == "festivo") " festivo" else ""}: $periodo.${if (t.optBoolean("proposta")) " (Turno ancora in proposta.)" else ""}")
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
                val d = k.split(":").getOrNull(1)?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
                d == null || !d.isBefore(today.minusDays(1))
            }.toSet()
        }

        fun checkRequests(ctx: Context, prefs: Prefs, state: JSONObject) {
            val events = eventsOf(state, prefs.me)
            val seen = prefs.seen.toMutableSet()
            if (!prefs.seenInitialized) {
                // Prima volta: non notificare lo storico.
                seen += events.map { it.first }
                prefs.seen = seen
                prefs.seenInitialized = true
                return
            }
            for ((key, title, text) in events) {
                if (key in seen) continue
                seen += key
                Notifier.show(ctx, Notifier.CH_CAMBI, key.hashCode(), title, text)
            }
            // Tiene solo le chiavi ancora presenti, per non crescere all'infinito.
            val present = events.map { it.first }.toSet()
            prefs.seen = seen.filter { it in present }.toSet()
        }
    }
}
