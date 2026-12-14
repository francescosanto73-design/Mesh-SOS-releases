plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Numero di versione: lo passa GitHub Actions (numero dell'esecuzione), cosi ogni build e piu nuova della precedente.
val vCode = (System.getenv("TURNI_VERSION_CODE") ?: "1").toInt()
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
}
