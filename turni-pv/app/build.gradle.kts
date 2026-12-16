plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Numero di versione: lo passa GitHub Actions (numero dell'esecuzione), cosi ogni build e piu nuova della precedente.
val vCode = (System.getenv("TURNI_VERSION_CODE") ?: "1").toInt()
// Configurazione Firebase (notifiche istantanee): la passa GitHub Actions dai secret. Vuota = senza Firebase.
fun envStr(k: String) = "\"" + (System.getenv(k) ?: "").replace("\\", "").replace("\"", "") + "\""
val ksFile = System.getenv("TURNI_KEYSTORE_FILE")?.let { file(it) }?.takeIf { it.exists() }

android {
    namespace = "it.turnipv"
    compileSdk = 34

    defaultConfig {
        applicationId = "it.turnipv.app"
        minSdk = 26
        targetSdk = 34
        versionCode = vCode
        versionName = "1.0.$vCode"
        buildConfigField("String", "FCM_APP_ID", envStr("FCM_APP_ID"))
        buildConfigField("String", "FCM_API_KEY", envStr("FCM_API_KEY"))
        buildConfigField("String", "FCM_PROJECT_ID", envStr("FCM_PROJECT_ID"))
        buildConfigField("String", "FCM_SENDER_ID", envStr("FCM_SENDER_ID"))
        // Indirizzo del server gia inserito nell'app: all'installazione basta il codice gruppo.
        buildConfigField("String", "DEFAULT_SERVER", envStr("TURNI_SERVER"))
    }

    signingConfigs {
        if (ksFile != null) {
            create("release") {
                storeFile = ksFile
                storeType = "pkcs12"
                storePassword = System.getenv("TURNI_KEYSTORE_PASSWORD")
                keyAlias = "turnipv"
                keyPassword = System.getenv("TURNI_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (ksFile != null) signingConfig = signingConfigs.getByName("release")
        }
    }
    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-ktx:1.9.0")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("androidx.work:work-runtime:2.9.1")
    implementation("com.google.firebase:firebase-messaging:24.0.0")
    implementation("androidx.fragment:fragment:1.8.2") // Firebase ne porta una versione vecchia

}
