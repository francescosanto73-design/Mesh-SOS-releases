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
import java.util.concurrent.TimeUnit

/**
 * Controllo in background (circa ogni 15 minuti, quando c'e rete):
 *  - nuove richieste di cambio di colleghi  -> notifica
 *  - qualcuno ha preso un mio turno         -> notifica
 *  - nuova versione dell'app sul server     -> notifica
 */
class CheckWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {

    override fun doWork(): Result {
        val prefs = Prefs(applicationContext)
        if (!prefs.configured) return Result.success()
        checkRequests(applicationContext, prefs)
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
                when (q.optString("status")) {
                    "open" -> if (from != me) out += Triple("open:$id", "Richiesta di cambio",
                        "$from cede il turno del $label. Apri l'app se puoi prenderlo tu.")
                    "accepted" -> if (from == me && me.isNotEmpty()) out += Triple("acc:$id", "Cambio accettato",
                        "${q.optString("accepted_by")} ha preso il tuo turno del $label.")
                }
            }
            return out
        }

        fun checkRequests(ctx: Context, prefs: Prefs) {
            val r = Api.call(prefs, "GET", "/api/state")
            if (r.status != 200) return
            val state = try { JSONObject(r.body) } catch (e: Exception) { return }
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
