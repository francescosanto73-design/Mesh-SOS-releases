# Metodi chiamati dalla pagina via JavaScript (window.Android.*)
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
