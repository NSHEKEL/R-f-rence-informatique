package ci.easygest.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Base64;
import android.view.View;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.URLUtil;
import android.widget.Button;
import android.widget.ProgressBar;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import org.json.JSONObject;
import java.io.OutputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** The EasyGest application itself, served by the shop computer. */
public class MainActivity extends AppCompatActivity {
    private BluetoothPrinterBridge printerBridge;


    /** Oldest WebView known to run the EasyGest bundle. */
    private static final int MINIMUM_WEBVIEW = 64;

    private static final String KEY_BUILD = "webview_build";

    private WebView webView;
    private ProgressBar progress;
    private volatile String currentPageUrl;
    private boolean pageFailed;
    private long lastBack;
    private byte[] pendingFile;
    private String pendingFileId;
    private final ExecutorService fileWorker = Executors.newSingleThreadExecutor();
    private final ActivityResultLauncher<Intent> saveDocument = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(), this::documentSelected);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        String server = ServerStore.url(this);
        if (server == null) {
            startActivity(new Intent(this, ServerActivity.class));
            finish();
            return;
        }

        setContentView(R.layout.activity_main);
        webView = findViewById(R.id.webview);
        progress = findViewById(R.id.progress);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setMediaPlaybackRequiresUserGesture(false);

        forgetCacheOfPreviousVersion();

        // window.EasyGestAndroid.notify(title, body) -> real Android notification.
        webView.addJavascriptInterface(new PushBridge(this), "EasyGestAndroid");

        printerBridge = new BluetoothPrinterBridge(this, this::isStandalonePage);
        printerBridge.attach(webView);
        webView.addJavascriptInterface(printerBridge, "EasyGestPrinter");
        refreshStoreBridge(ServerStore.mode(this));
        webView.addJavascriptInterface(new FileBridge(), "EasyGestFiles");
        webView.setDownloadListener((url, userAgent, disposition, mime, length) -> {
            if (url.startsWith("blob:") || url.startsWith("data:")) {
                String name = URLUtil.guessFileName(url, disposition, mime);
                webView.evaluateJavascript("fetch(" + JSONObject.quote(url) + ").then(r=>r.blob()).then(b=>{"
                        + "const r=new FileReader();r.onload=()=>EasyGestFiles.save('download',"
                        + JSONObject.quote(name) + "," + JSONObject.quote(mime == null ? "application/octet-stream" : mime)
                        + ",r.result.split(',')[1]);r.readAsDataURL(b);})"
                        + ".catch(()=>console.error('Téléchargement impossible'));", null);
            } else if (url.startsWith("https://") || url.startsWith("http://")) {
                startActivity(new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)));
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                currentPageUrl = url;
                super.onPageStarted(view, url, favicon);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progress.setVisibility(View.GONE);
                view.postDelayed(() -> warnIfBlank(view), 4000);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request,
                                        WebResourceError error) {
                if (request.isForMainFrame()) {
                    pageFailed = true;
                    progress.setVisibility(View.GONE);
                    Toast.makeText(MainActivity.this, R.string.offline,
                            Toast.LENGTH_LONG).show();
                }
            }
        });

        // The barcode/QR scanner of the sales screen needs the camera.
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> request.grant(request.getResources()));
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    pageFailed = true;
                }
                return true;
            }
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                webView.evaluateJavascript("window.__easygestMobileAtHome === true", (String atHome) -> {
                    if (!"true".equals(atHome)
                            && ServerStore.MODE_STANDALONE.equals(ServerStore.mode(MainActivity.this))) {
                        // The standalone screens are in-page navigation: no
                        // WebView history exists, so Back means "dashboard".
                        lastBack = 0;
                        webView.evaluateJavascript("window.go && go('home')", null);
                        return;
                    }
                    if (!"true".equals(atHome) && webView.canGoBack()) {
                        lastBack = 0;
                        webView.goBack();
                        return;
                    }
                    long now = SystemClock.elapsedRealtime();
                    if (lastBack != 0 && now - lastBack < 2000) finish();
                    else {
                        lastBack = now;
                        Toast.makeText(MainActivity.this, "Appuyez encore pour quitter", Toast.LENGTH_SHORT).show();
                    }
                });
            }
        });

        // Une seule demande groupée : Android refuse les demandes simultanées,
        // la caméra ou les notifications passaient à la trappe quand plusieurs
        // permissions manquaient au premier démarrage.
        java.util.List<String> missing = new java.util.ArrayList<>();
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.CAMERA);
        }
        // Android 13+ asks before the app may raise notifications.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && ContextCompat.checkSelfPermission(this,
                        Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        // Android 12+ asks before the app may talk to Bluetooth printers.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && ContextCompat.checkSelfPermission(this,
                        Manifest.permission.BLUETOOTH_CONNECT)
                        != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.BLUETOOTH_CONNECT);
        }
        if (!missing.isEmpty()) {
            ActivityCompat.requestPermissions(this,
                    missing.toArray(new String[0]), 1);
        }

        Button options = findViewById(R.id.options);
        options.setOnClickListener((View view) -> showOptions());

        currentPageUrl = server;
        webView.loadUrl(server);
        AppUpdater.check(this);
    }

    /**
     * A new application version ships new pages: the copy kept by the WebView
     * would otherwise mix old scripts with new ones and show a blank screen.
     */
    private void forgetCacheOfPreviousVersion() {
        SharedPreferences prefs = ServerStore.prefs(this);
        String installed = BuildConfig.VERSION_NAME;
        if (installed.equals(prefs.getString(KEY_BUILD, ""))) {
            return;
        }
        webView.clearCache(true);
        prefs.edit().putString(KEY_BUILD, installed).apply();
    }

    /** A blank window means the page failed: say what to do instead. */
    private void warnIfBlank(WebView view) {
        view.evaluateJavascript(
                "document.body ? document.body.innerText.trim().length : 0",
                (String value) -> {
                    boolean empty = "0".equals(value) || "null".equals(value);
                    if (!empty) {
                        return;
                    }
                    // Whatever the cause (old engine, console error, network),
                    // the browser remains the reliable way out — always offer it.
                    offerOpenInBrowser();
                });
    }

    /**
     * The system WebView cannot run the app, but the phone's browser can:
     * offer to continue there instead of leaving the user on a blank screen.
     */
    private void offerOpenInBrowser() {
        String server = ServerStore.url(this);
        if (server == null) {
            return;
        }
        int major = webViewMajor();
        String detail = getString(
                outdatedWebView() ? R.string.webview_old : R.string.page_error)
                + getString(R.string.webview_version,
                        major > 0 ? "Chrome " + major : getString(R.string.unknown));
        new AlertDialog.Builder(this)
                .setTitle(R.string.app_name)
                .setMessage(detail)
                .setPositiveButton(R.string.open_browser, (dialog, which) ->
                        startActivity(new Intent(Intent.ACTION_VIEW,
                                android.net.Uri.parse(server))))
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    /** Very old system WebViews cannot run the EasyGest scripts. */
    private boolean outdatedWebView() {
        int major = webViewMajor();
        // Version unknown: let the page try; a blank render is reported as a
        // plain page error instead of wrongly blaming the engine.
        return major >= 0 && major < MINIMUM_WEBVIEW;
    }

    /**
     * The engine's real version. On API < 26 there is no
     * getCurrentWebViewPackage(), but Android 7 devices can still use an
     * up-to-date Chrome as their WebView: read the version from the user
     * agent ("… Chrome/120.0.0.0 …") instead of assuming the engine is old.
     */
    private int webViewMajor() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            PackageInfo info = WebView.getCurrentWebViewPackage();
            if (info != null && info.versionName != null) {
                try {
                    return Integer.parseInt(info.versionName.split("\\.")[0]);
                } catch (NumberFormatException ignored) {
                }
            }
        }
        String agent = webView.getSettings().getUserAgentString();
        java.util.regex.Matcher matcher =
                java.util.regex.Pattern.compile("Chrome/(\\d+)").matcher(agent);
        try {
            return matcher.find() ? Integer.parseInt(matcher.group(1)) : -1;
        } catch (NumberFormatException error) {
            return -1;
        }
    }

    /** Reload / change server, reachable without an action bar. */
    public final class FileBridge {
        @JavascriptInterface
        public void save(String id, String name, String mime, String base64) {
            if (base64 == null || base64.length() > 28 * 1024 * 1024) {
                fileResult(id, "", "Fichier trop volumineux", false);
                return;
            }
            final byte[] bytes;
            try { bytes = Base64.decode(base64, Base64.DEFAULT); }
            catch (IllegalArgumentException error) { fileResult(id, "", "Fichier invalide", false); return; }
            runOnUiThread(() -> {
                if (pendingFile != null) { fileResult(id, "", "Un enregistrement est déjà en cours", false); return; }
                pendingFile = bytes;
                pendingFileId = id;
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType(mime == null || mime.isEmpty() ? "application/octet-stream" : mime);
                intent.putExtra(Intent.EXTRA_TITLE, name == null ? "rapport" : name.replace('/', '_').replace('\\', '_'));
                try { saveDocument.launch(intent); }
                catch (Exception error) {
                    pendingFile = null; pendingFileId = null;
                    fileResult(id, "", "Impossible d'ouvrir le sélecteur de fichier", false);
                }
            });
        }
    }

    private void documentSelected(ActivityResult result) {
        byte[] bytes = pendingFile;
        String id = pendingFileId;
        pendingFile = null;
        pendingFileId = null;
        if (id == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            fileResult(id, "", "", true);
            return;
        }
        android.net.Uri uri = result.getData().getData();
        fileWorker.execute(() -> {
            try {
                try (OutputStream output = getContentResolver().openOutputStream(uri)) {
                    if (output == null || bytes == null) throw new java.io.IOException();
                    output.write(bytes);
                }
                fileResult(id, uri.toString(), "", false);
            } catch (Exception error) { fileResult(id, "", "Enregistrement du fichier impossible", false); }
        });
    }

    private void fileResult(String id, String path, String error, boolean cancelled) {
        runOnUiThread(() -> {
            if (!isDestroyed()) webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('easygest-file-saved',{detail:{id:"
                    + JSONObject.quote(id) + ",path:" + JSONObject.quote(path) + ",error:" + JSONObject.quote(error)
                    + ",cancelled:" + cancelled + "}}));", null);
        });
    }

    @Override
    protected void onDestroy() {
        fileWorker.shutdown();
        super.onDestroy();
    }

    private void showOptions() {
        String mode = ServerStore.mode(this);
        java.util.List<CharSequence> entries = new java.util.ArrayList<>();
        java.util.List<Runnable> actions = new java.util.ArrayList<>();
        entries.add(getString(R.string.reload));
        actions.add(() -> {
            pageFailed = false;
            webView.clearCache(true);
            webView.reload();
        });
        if (!ServerStore.MODE_SELL.equals(mode)) {
            boolean configured = ServerStore.sellUrl(this) != null;
            entries.add(getString(configured ? R.string.switch_sell : R.string.server_setup));
            actions.add(() -> switchMode(ServerStore.MODE_SELL));
        }
        if (!ServerStore.MODE_STANDALONE.equals(mode)) {
            entries.add(getString(R.string.switch_standalone));
            actions.add(() -> switchMode(ServerStore.MODE_STANDALONE));
        }
        if (!ServerStore.MODE_FOLLOW.equals(mode)) {
            entries.add(getString(R.string.switch_follow));
            actions.add(() -> switchMode(ServerStore.MODE_FOLLOW));
        }
        if (ServerStore.MODE_SELL.equals(mode)) {
            entries.add(getString(R.string.server_change_keep));
            actions.add(() -> {
                startActivity(new Intent(this, ServerActivity.class));
                finish();
            });
        }
        new AlertDialog.Builder(this)
                .setTitle(R.string.app_name)
                .setItems(entries.toArray(new CharSequence[0]),
                        (dialog, which) -> actions.get(which).run())
                .show();
    }

    /**
     * Modes are switched, never erased: the till address, the remote session
     * and the autonomous shop each keep their own memory, so coming back to a
     * mode finds everything exactly as it was left.
     */
    private void switchMode(String mode) {
        if (ServerStore.MODE_SELL.equals(mode) && ServerStore.sellUrl(this) == null) {
            startActivity(new Intent(this, ServerActivity.class));
            finish();
            return;
        }
        ServerStore.setMode(this, mode);
        if (ServerStore.url(this) == null) {
            startActivity(new Intent(this, ServerActivity.class));
            finish();
            return;
        }
        // A fresh activity rather than an in-place navigation: the new
        // WebView has never shown another page, so the store bridge is
        // correct from the first instant and Back cannot resurrect anything.
        recreate();
    }

    /**
     * The store object only exists while the standalone till is in use: any
     * other page — including the one being left, while the new page loads —
     * simply has no EasyGestStore to call.
     */
    private void refreshStoreBridge(String mode) {
        webView.removeJavascriptInterface("EasyGestStore");
        if (ServerStore.MODE_STANDALONE.equals(mode)) {
            webView.addJavascriptInterface(new StoreBridge(), "EasyGestStore");
        }
    }

    /**
     * Key/value memory offered to the autonomous shop. The WebView storage of
     * file pages has varied across Android versions, while this bridge is
     * exact on all of them — the shop's data must never depend on WebView
     * internals.
     */
    public final class StoreBridge {
        private static final String PREFS = "easygest_standalone";

        /**
         * Only the bundled shop page may reach this memory: the bridge exists
         * in every mode, and a compromised shop server must never read or
         * rewrite sales the operator keeps in the phone.
         */
        private boolean allowed() {
            // Both conditions, because each closes a race the other leaves
            // open: the mode alone can be reverted behind a restored page,
            // the tracked page alone is stale while a new one is loading.
            // The bridge runs off the UI thread, so the page comes from
            // onPageStarted rather than webView.getUrl().
            return isStandalonePage();
        }

        @JavascriptInterface
        public String get(String key) {
            if (!allowed()) {
                return null;
            }
            return getSharedPreferences(PREFS, 0).getString(key, null);
        }

        @JavascriptInterface
        public void set(String key, String value) {
            if (!allowed()) {
                return;
            }
            getSharedPreferences(PREFS, 0).edit().putString(key, value).apply();
        }
    }


    /** Vrai quand la page affichée est la caisse autonome embarquée. */
    private boolean isStandalonePage() {
        boolean standalone = ServerStore.MODE_STANDALONE.equals(
                ServerStore.mode(this));
        String current = currentPageUrl;
        return standalone && current != null && current.startsWith("file://");
    }
}
