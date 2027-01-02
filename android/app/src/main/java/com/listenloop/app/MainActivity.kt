package com.listenloop.app

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var playerContainer: FrameLayout
    private lateinit var playerWebView: WebView
    private lateinit var appWebView: WebView
    private lateinit var assetLoader: WebViewAssetLoader

    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newCachedThreadPool()

    private var ytBridgeScript: String = ""
    private var currentVideoId: String = ""
    private var pendingVideoId: String = ""
    private var appReady: Boolean = false

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingExportContent: String = ""

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val cb = filePathCallback
        filePathCallback = null
        if (cb == null) return@registerForActivityResult
        if (result.resultCode == Activity.RESULT_OK && result.data != null) {
            val data = result.data!!
            val uris = mutableListOf<Uri>()
            val clip = data.clipData
            if (clip != null) {
                for (i in 0 until clip.itemCount) {
                    clip.getItemAt(i)?.uri?.let { uris.add(it) }
                }
            } else {
                data.data?.let { uris.add(it) }
            }
            cb.onReceiveValue(uris.toTypedArray())
        } else {
            cb.onReceiveValue(null)
        }
    }

    private val exportDocumentLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val content = pendingExportContent
        pendingExportContent = ""
        if (result.resultCode == Activity.RESULT_OK) {
            val uri = result.data?.data
            if (uri != null) {
                ioExecutor.execute {
                    try {
                        contentResolver.openOutputStream(uri)?.use { os ->
                            os.write(content.toByteArray(Charsets.UTF_8))
                            os.flush()
                        }
                        mainHandler.post {
                            Toast.makeText(this, "导出文件保存成功", Toast.LENGTH_SHORT).show()
                        }
                    } catch (e: Exception) {
                        mainHandler.post {
                            Toast.makeText(this, "保存失败：${e.message}", Toast.LENGTH_LONG).show()
                        }
                    }
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        ytBridgeScript = readAssetText("yt-mobile-bridge.js")

        assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        // Root vertical split layout: Top 16:9 YouTube Player + Bottom ListenLoop UI
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#080C15"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        val screenWidth = resources.displayMetrics.widthPixels
        val playerHeight = (screenWidth * 9) / 16

        playerContainer = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                playerHeight
            )
            visibility = View.GONE
        }

        playerWebView = WebView(this).apply {
            setBackgroundColor(Color.BLACK)
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        setupPlayerWebView(playerWebView)
        playerContainer.addView(playerWebView)

        appWebView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#080C15"))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
        }
        setupAppWebView(appWebView)

        root.addView(playerContainer)
        root.addView(appWebView)
        setContentView(root)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                appWebView.evaluateJavascript("window.__LL_HANDLE_BACK__ ? window.__LL_HANDLE_BACK__() : false") { ret ->
                    if (ret != "true") {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        })

        // Handle cold-start Share Intent or YouTube URL
        extractVideoIdFromIntent(intent)?.let { vid ->
            pendingVideoId = vid
        }

        appWebView.loadUrl("https://appassets.androidplatform.net/assets/app/index.html")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        extractVideoIdFromIntent(intent)?.let { vid ->
            openVideoInPlayer(vid, notifyApp = true)
        }
    }

    override fun onPause() {
        super.onPause()
        if (currentVideoId.isNotEmpty()) {
            evalInPlayer("window.__LL_YT_CMD__ && window.__LL_YT_CMD__({ action: 'pause' });")
        }
    }

    override fun onDestroy() {
        try {
            playerWebView.destroy()
            appWebView.destroy()
        } catch (_: Exception) {
        }
        ioExecutor.shutdownNow()
        super.onDestroy()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupPlayerWebView(wv: WebView) {
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(wv, true)

        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            useWideViewPort = true
            loadWithOverviewMode = true
            userAgentString =
                "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
        }

        wv.addJavascriptInterface(PlayerNativeBridge(), "ListenLoopPlayerNative")
        wv.webChromeClient = WebChromeClient()
        wv.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                if (url != null && url.contains("youtube.com")) {
                    injectYtBridge()
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (url != null && url.contains("youtube.com")) {
                    injectYtBridge()
                    mainHandler.postDelayed({ injectYtBridge() }, 900)
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url?.toString() ?: return false
                // Keep YouTube navigation inside the player WebView; block stray external app redirects
                if (url.startsWith("https://m.youtube.com") ||
                    url.startsWith("https://www.youtube.com") ||
                    url.startsWith("https://accounts.google.com") ||
                    url.startsWith("https://consent.youtube.com")
                ) {
                    return false
                }
                return true
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupAppWebView(wv: WebView) {
        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = false
        }

        wv.addJavascriptInterface(AppNativeBridge(), "ListenLoopNative")

        wv.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                return try {
                    val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    this@MainActivity.filePathCallback = null
                    false
                }
            }
        }

        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                return assetLoader.shouldInterceptRequest(request.url)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                appReady = true
                if (pendingVideoId.isNotEmpty()) {
                    val vid = pendingVideoId
                    pendingVideoId = ""
                    openVideoInPlayer(vid, notifyApp = true)
                }
            }
        }
    }

    private fun readAssetText(path: String): String {
        return try {
            assets.open(path).bufferedReader(Charsets.UTF_8).use { it.readText() }
        } catch (_: Exception) {
            ""
        }
    }

    private fun injectYtBridge() {
        if (ytBridgeScript.isNotEmpty()) {
            playerWebView.evaluateJavascript(ytBridgeScript, null)
        }
    }

    private fun evalInPlayer(js: String) {
        mainHandler.post {
            playerWebView.evaluateJavascript(js, null)
        }
    }

    private fun dispatchToApp(eventJson: String) {
        mainHandler.post {
            if (!appReady) return@post
            val quoted = JSONObject.quote(eventJson)
            appWebView.evaluateJavascript(
                "window.__LL_ON_NATIVE_EVENT__ && window.__LL_ON_NATIVE_EVENT__(JSON.parse($quoted));",
                null
            )
        }
    }

    private fun openVideoInPlayer(videoId: String, notifyApp: Boolean) {
        val clean = extractYouTubeVideoId(videoId) ?: return
        currentVideoId = clean
        mainHandler.post {
            playerContainer.visibility = View.VISIBLE
            playerWebView.loadUrl("https://m.youtube.com/watch?v=$clean")
            if (notifyApp) {
                val ev = JSONObject().apply {
                    put("type", "VIDEO_OPENED")
                    put("videoId", clean)
                }
                dispatchToApp(ev.toString())
            }
        }
    }

    private fun extractVideoIdFromIntent(intent: Intent?): String? {
        if (intent == null) return null
        val action = intent.action
        if (action == Intent.ACTION_SEND && intent.type == "text/plain") {
            val shared = intent.getStringExtra(Intent.EXTRA_TEXT)
                ?: intent.getStringExtra(Intent.EXTRA_SUBJECT)
            return extractYouTubeVideoId(shared)
        }
        if (action == Intent.ACTION_VIEW) {
            return extractYouTubeVideoId(intent.dataString)
        }
        return null
    }

    private fun extractYouTubeVideoId(raw: String?): String? {
        val text = raw?.trim() ?: return null
        if (text.isEmpty()) return null
        if (Regex("^[A-Za-z0-9_-]{11}$").matches(text)) {
            return text
        }
        val patterns = listOf(
            Regex("(?:youtu\\.be/|youtube\\.com/shorts/|youtube\\.com/embed/|youtube\\.com/live/)([A-Za-z0-9_-]{11})"),
            Regex("[?&]v=([A-Za-z0-9_-]{11})")
        )
        for (p in patterns) {
            val m = p.find(text)
            if (m != null && m.groupValues.size > 1) {
                return m.groupValues[1]
            }
        }
        return null
    }

    private fun isAllowedEndpointUrl(rawUrl: String): Boolean {
        return try {
            val parsed = URL(rawUrl.trim())
            when (parsed.protocol.lowercase()) {
                "https" -> parsed.host.isNotEmpty()
                "http" -> {
                    val host = parsed.host.lowercase()
                    host == "localhost" || host == "127.0.0.1" || host == "[::1]"
                }
                else -> false
            }
        } catch (_: Exception) {
            false
        }
    }

    // Bridge called by YouTube mobile WebView (top half)
    private inner class PlayerNativeBridge {
        @JavascriptInterface
        fun postEvent(eventJson: String) {
            dispatchToApp(eventJson)
        }
    }

    // Bridge called by ListenLoop App WebView (bottom half)
    private inner class AppNativeBridge {
        @JavascriptInterface
        fun getPendingVideoId(): String {
            return currentVideoId
        }

        @JavascriptInterface
        fun loadVideo(rawUrlOrId: String): Boolean {
            val vid = extractYouTubeVideoId(rawUrlOrId) ?: return false
            openVideoInPlayer(vid, notifyApp = true)
            return true
        }

        @JavascriptInterface
        fun setPlayerVisible(visible: Boolean) {
            mainHandler.post {
                val shouldShow = visible && currentVideoId.isNotEmpty()
                playerContainer.visibility = if (shouldShow) View.VISIBLE else View.GONE
                if (!shouldShow && currentVideoId.isNotEmpty()) {
                    evalInPlayer("window.__LL_YT_CMD__ && window.__LL_YT_CMD__({ action: 'pause' });")
                }
            }
        }

        @JavascriptInterface
        fun playerCommand(cmdJson: String) {
            val quoted = JSONObject.quote(cmdJson)
            evalInPlayer("window.__LL_YT_CMD__ && window.__LL_YT_CMD__(JSON.parse($quoted));")
        }

        @JavascriptInterface
        fun openExternalUrl(url: String) {
            mainHandler.post {
                try {
                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
                    startActivity(intent)
                } catch (_: Exception) {
                    Toast.makeText(this@MainActivity, "无法打开链接", Toast.LENGTH_SHORT).show()
                }
            }
        }

        @JavascriptInterface
        fun exportFile(filename: String, mimeType: String, content: String) {
            mainHandler.post {
                try {
                    pendingExportContent = content
                    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = if (mimeType.isNotEmpty()) mimeType else "application/json"
                        putExtra(Intent.EXTRA_TITLE, filename)
                    }
                    exportDocumentLauncher.launch(intent)
                } catch (_: Exception) {
                    pendingExportContent = ""
                    Toast.makeText(this@MainActivity, "无法打开系统保存对话框", Toast.LENGTH_SHORT).show()
                }
            }
        }

        @JavascriptInterface
        fun aiRequest(reqId: String, payloadJson: String) {
            ioExecutor.execute {
                val startedAt = System.currentTimeMillis()
                val resultObj = JSONObject()
                try {
                    val req = JSONObject(payloadJson)
                    val urlStr = req.optString("url", "").trim()
                    if (!isAllowedEndpointUrl(urlStr)) {
                        resultObj.put("ok", false)
                        resultObj.put("status", 0)
                        resultObj.put("error", "仅支持 HTTPS 或本机 localhost 接口地址。")
                    } else {
                        val method = if (req.optString("method", "POST").equals("GET", true)) "GET" else "POST"
                        val timeoutMs = req.optInt("timeoutMs", 45000).coerceIn(5000, 90000)
                        val apiKey = req.optString("apiKey", "").trim()
                        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                            requestMethod = method
                            connectTimeout = timeoutMs
                            readTimeout = timeoutMs
                            instanceFollowRedirects = true
                            if (method != "GET") {
                                doOutput = true
                                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                            }
                            if (apiKey.isNotEmpty()) {
                                setRequestProperty("Authorization", "Bearer $apiKey")
                            }
                            val extra = req.optJSONObject("extraHeaders")
                            if (extra != null) {
                                val keys = extra.keys()
                                while (keys.hasNext()) {
                                    val k = keys.next()
                                    val v = extra.optString(k, "")
                                    val low = k.lowercase()
                                    if (v.isNotEmpty() && low != "authorization" && low != "content-type" && low != "host") {
                                        setRequestProperty(k, v)
                                    }
                                }
                            }
                        }

                        if (method != "GET") {
                            val bodyStr = when (val rawBody = req.opt("body")) {
                                is String -> rawBody
                                null -> "{}"
                                else -> rawBody.toString()
                            }
                            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                                writer.write(bodyStr)
                                writer.flush()
                            }
                        }

                        val status = conn.responseCode
                        val finalUrl = conn.url?.toString() ?: urlStr
                        if (!isAllowedEndpointUrl(finalUrl)) {
                            resultObj.put("ok", false)
                            resultObj.put("status", 0)
                            resultObj.put("error", "接口重定向到了不安全的地址，已拦截。")
                        } else {
                            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                            val rawText = if (stream != null) {
                                BufferedReader(InputStreamReader(stream, Charsets.UTF_8)).use { it.readText() }
                            } else {
                                ""
                            }
                            val maxChars = 512 * 1024
                            val safeText = if (rawText.length > maxChars) rawText.substring(0, maxChars) else rawText
                            resultObj.put("ok", status in 200..299)
                            resultObj.put("status", status)
                            resultObj.put("statusText", conn.responseMessage ?: "")
                            resultObj.put("bodyText", safeText)
                            resultObj.put("error", "")
                        }
                        conn.disconnect()
                    }
                } catch (e: Exception) {
                    resultObj.put("ok", false)
                    resultObj.put("status", 0)
                    resultObj.put("bodyText", "")
                    resultObj.put("error", e.message ?: "网络请求失败")
                }

                resultObj.put("durationMs", System.currentTimeMillis() - startedAt)
                val outJson = resultObj.toString()
                mainHandler.post {
                    val qId = JSONObject.quote(reqId)
                    val qRes = JSONObject.quote(outJson)
                    appWebView.evaluateJavascript(
                        "window.__LL_ON_AI_RESPONSE__ && window.__LL_ON_AI_RESPONSE__($qId, JSON.parse($qRes));",
                        null
                    )
                }
            }
        }
    }
}
