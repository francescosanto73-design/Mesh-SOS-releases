package it.turnipv

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.util.Calendar
import java.util.TimeZone
import java.util.concurrent.Executors

class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private lateinit var prefs: Prefs
    private val io = Executors.newCachedThreadPool()
    private val askNotif = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        Notifier.createChannels(this)
        handleConfigLink(intent)

        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = false
        web.settings.allowContentAccess = false
        web.addJavascriptInterface(Bridge(), "Android")
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.host == "appassets.androidplatform.net") return false
                openExternal(request.url)
                return true
            }
        }
        setContentView(web)
        web.loadUrl("https://appassets.androidplatform.net/assets/index.html")

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                web.evaluateJavascript("window.__native && window.__native.back ? window.__native.back() : false") { r ->
                    if (r != "true") finish()
                }
            }
        })

        if (Build.VERSION.SDK_INT >= 33) askNotif.launch(android.Manifest.permission.POST_NOTIFICATIONS)
        CheckWorker.schedule(this)
        Push.init(this)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (handleConfigLink(intent)) { Push.init(this); web.reload() }
    }

    override fun onResume() {
        super.onResume()
        if (::web.isInitialized) js("window.__native && window.__native.resumed && window.__native.resumed()")
    }

    override fun onDestroy() {
        io.shutdown()
        super.onDestroy()
    }

    /** turnipv://config?server=https%3A%2F%2Fturni-pv.nome.workers.dev&code=XYZ (dal link di invito) */
    private fun handleConfigLink(intent: Intent?): Boolean {
        val u = intent?.data ?: return false
        if (u.scheme != "turnipv" || u.host != "config") return false
        val server = u.getQueryParameter("server")
        val code = u.getQueryParameter("code")
        if (server.isNullOrBlank() || code.isNullOrBlank()) return false
        prefs.server = server
        prefs.code = code
        return true
    }

    private fun openExternal(uri: Uri) {
        try { startActivity(Intent(Intent.ACTION_VIEW, uri)) } catch (_: ActivityNotFoundException) {}
    }

    private fun js(code: String) = runOnUiThread { web.evaluateJavascript(code, null) }

    private fun q(s: String) = JSONObject.quote(s)

    /** Metodi chiamabili dalla pagina come window.Android.<metodo>(...). */
    inner class Bridge {
        @JavascriptInterface
        fun getConfig(): String = JSONObject()
            .put("server", prefs.server).put("code", prefs.code).put("me", prefs.me)
            .put("versionCode", Updater.installedVersion(this@MainActivity))
            .put("versionName", packageManager.getPackageInfo(packageName, 0).versionName)
            .toString()

        @JavascriptInterface
        fun saveConfig(server: String, code: String) { prefs.server = server; prefs.code = code; Push.init(this@MainActivity) }

        @JavascriptInterface
        fun setMe(name: String) {
            prefs.me = name
            prefs.seenInitialized = false // ricalcola cosa e gia stato visto per la nuova persona
        }

        /** Chiamata HTTP asincrona: risponde con window.__native.done(id, status, body). */
        @JavascriptInterface
        fun request(id: String, method: String, path: String, body: String?) {
            if (!path.startsWith("/api/")) return
            io.execute {
                val r = Api.call(prefs, method, path, body?.takeIf { it.isNotEmpty() })
                js("window.__native.done(${q(id)}, ${r.status}, ${q(r.body)})")
            }
        }

        /** La pagina ha mostrato questo stato: non notificare di nuovo quelle richieste. */
        @JavascriptInterface
        fun markSeen(stateJson: String) {
            try {
                // Quello che si vede nell'app aperta non va notificato di nuovo.
                val max = CheckWorker.maxEvent(JSONObject(stateJson))
                if (max > prefs.lastEvent) prefs.lastEvent = max
                val maxC = CheckWorker.maxChat(JSONObject(stateJson))
                if (maxC > prefs.lastChat) prefs.lastChat = maxC
            } catch (_: Exception) {}
        }

        /** Condivide un testo con le app del telefono (WhatsApp, SMS, email...): sceglie la persona. */
        @JavascriptInterface
        fun share(text: String) {
            runOnUiThread {
                val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
                startActivity(Intent.createChooser(send, "Condividi con"))
            }
        }

        /** Condivide un file creato dalla pagina (es. l'esportazione dei turni in Excel), passato in base64. */
        @JavascriptInterface
        fun shareFile(name: String, mime: String, base64: String) {
            val safe = name.replace(Regex("[^A-Za-z0-9._ -]"), "_").take(80).ifBlank { "turni" }
            val dir = java.io.File(cacheDir, "export").apply { mkdirs() }
            dir.listFiles()?.forEach { it.delete() }
            val file = java.io.File(dir, safe)
            file.writeBytes(android.util.Base64.decode(base64, android.util.Base64.DEFAULT))
            val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.files", file)
            runOnUiThread {
                val send = Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                startActivity(Intent.createChooser(send, "Invia con"))
            }
        }

        /** Apre l'app Calendario del telefono con il turno gia compilato (evento di giornata intera). */
        @JavascriptInterface
        fun addToCalendar(title: String, startYmd: String, endYmdExclusive: String, details: String) {
            fun utcMillis(ymd: String): Long {
                val (y, m, d) = ymd.split("-").map { it.toInt() }
                return Calendar.getInstance(TimeZone.getTimeZone("UTC")).apply {
                    clear(); set(y, m - 1, d)
                }.timeInMillis
            }
            val i = Intent(Intent.ACTION_INSERT).setData(CalendarContract.Events.CONTENT_URI)
                .putExtra(CalendarContract.Events.TITLE, title)
                .putExtra(CalendarContract.Events.DESCRIPTION, details)
                .putExtra(CalendarContract.EXTRA_EVENT_ALL_DAY, true)
                .putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, utcMillis(startYmd))
                .putExtra(CalendarContract.EXTRA_EVENT_END_TIME, utcMillis(endYmdExclusive))
            runOnUiThread {
                try { startActivity(i) } catch (_: ActivityNotFoundException) {
                    js("window.__native.toast('Nessuna app Calendario trovata sul telefono')")
                }
            }
        }

        /** Risponde con window.__native.update(json | null). */
        @JavascriptInterface
        fun checkUpdate() {
            io.execute {
                val u = Updater.check(this@MainActivity, prefs)
                js("window.__native.update(${u?.toJson() ?: "null"})")
            }
        }

        /** Apre l'installatore di Android sul file scaricato (dall'Activity in primo piano: sempre consentito). */
        private fun openInstaller(file: java.io.File) {
            try {
                val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.files", file)
                startActivity(Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
                js("window.__native.updateProgress(${q("Tocca \"Aggiorna\" o \"Installa\" nella finestra di Android.")}, false)")
            } catch (e: Exception) {
                js("window.__native.updateProgress(${q("Non riesco ad aprire l'installatore: scarica l'app da ${prefs.server}/app/turni-pv.apk")}, false)")
            }
        }

        @JavascriptInterface
        fun installUpdate() {
            if (!packageManager.canRequestPackageInstalls()) {
                js("window.__native.updateProgress(${q("Consenti a Turni PV di installare app, poi torna qui e tocca di nuovo Aggiorna.")}, false)")
                runOnUiThread {
                    startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
                }
                return
            }
            io.execute {
                try {
                    val u = Updater.check(this@MainActivity, prefs)
                        ?: return@execute js("window.__native.updateProgress(${q("Hai gia l'ultima versione.")}, false)")
                    val file = Updater.download(this@MainActivity, prefs, u) { msg ->
                        js("window.__native.updateProgress(${q(msg)}, true)")
                    }
                    runOnUiThread { openInstaller(file) }
                } catch (e: Exception) {
                    js("window.__native.updateProgress(${q(e.message ?: "Aggiornamento non riuscito")}, false)")
                }
            }
        }
    }
}
