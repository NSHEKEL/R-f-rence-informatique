package ci.easygest.mobile;

import android.app.Activity;
import android.app.ProgressDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.widget.Toast;

import androidx.appcompat.app.AlertDialog;
import androidx.core.content.FileProvider;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Proposes the published application update, Edifica style: the phone asks
 * the central server at startup, and a newer version can be downloaded and
 * installed without ever leaving the application.
 */
final class AppUpdater {

    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();

    private AppUpdater() {
    }

    /** Check once per application start; silent on any network problem. */
    static void check(Activity activity) {
        WORKER.execute(() -> {
            try {
                String body = new String(readAll(open(ServerStore.CENTRAL_URL + "/api/central/app-version", 10000)));
                JSONObject info = new JSONObject(body);
                String published = info.optString("version", "");
                String apkUrl = info.optString("apk_url", "");
                if (published.isEmpty() || apkUrl.isEmpty() || !newer(published, BuildConfig.VERSION_NAME)) {
                    return;
                }
                new Handler(Looper.getMainLooper()).post(() -> propose(activity, published, apkUrl));
            } catch (Exception ignored) {
                // Offline phone or central unreachable: the next start retries.
            }
        });
    }

    /** Strict semver comparison of x.y.z names. */
    static boolean newer(String published, String installed) {
        try {
            String[] next = published.split("\\.");
            String[] current = installed.split("\\.");
            for (int index = 0; index < 3; index++) {
                int ahead = Integer.parseInt(next[index]);
                int here = Integer.parseInt(current[index]);
                if (ahead != here) {
                    return ahead > here;
                }
            }
        } catch (Exception ignored) {
            return false;
        }
        return false;
    }

    private static void propose(Activity activity, String version, String apkUrl) {
        if (activity.isFinishing() || activity.isDestroyed()) {
            return;
        }
        new AlertDialog.Builder(activity)
                .setTitle("Mise à jour EasyGest " + version)
                .setMessage("Une nouvelle version est disponible. La mise à jour se télécharge et s'installe sans rien perdre des données.")
                .setPositiveButton("Mettre à jour", (dialog, which) -> download(activity, version, apkUrl))
                .setNegativeButton("Plus tard", null)
                .show();
    }

    private static void download(Activity activity, String version, String apkUrl) {
        ProgressDialog progress = new ProgressDialog(activity);
        progress.setTitle("Téléchargement EasyGest " + version);
        progress.setMessage("Connexion…");
        progress.setProgressStyle(ProgressDialog.STYLE_HORIZONTAL);
        progress.setMax(100);
        progress.setCancelable(false);
        progress.show();
        WORKER.execute(() -> {
            Handler ui = new Handler(Looper.getMainLooper());
            try {
                HttpURLConnection connection = open(apkUrl, 30000);
                int total = connection.getContentLength();
                File target = new File(activity.getCacheDir(), "easygest-update.apk");
                try (InputStream input = connection.getInputStream();
                     OutputStream output = new FileOutputStream(target)) {
                    byte[] buffer = new byte[65536];
                    long done = 0;
                    int read;
                    while ((read = input.read(buffer)) != -1) {
                        output.write(buffer, 0, read);
                        done += read;
                        if (total > 0) {
                            int percent = (int) (done * 100 / total);
                            long mb = done / 1048576;
                            ui.post(() -> {
                                progress.setProgress(percent);
                                progress.setMessage(mb + " Mo");
                            });
                        }
                    }
                }
                ui.post(() -> {
                    progress.dismiss();
                    install(activity, target);
                });
            } catch (Exception error) {
                ui.post(() -> {
                    progress.dismiss();
                    Toast.makeText(activity, "Téléchargement impossible : vérifiez la connexion et réessayez.", Toast.LENGTH_LONG).show();
                });
            }
        });
    }

    private static void install(Activity activity, File apk) {
        Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".updatefiles", apk);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        activity.startActivity(intent);
    }

    /** Open a connection, following the download redirects by hand. */
    private static HttpURLConnection open(String address, int timeout) throws Exception {
        String current = address;
        for (int hop = 0; hop < 5; hop++) {
            HttpURLConnection connection = (HttpURLConnection) new URL(current).openConnection();
            connection.setConnectTimeout(timeout);
            connection.setReadTimeout(timeout);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("User-Agent", "EasyGest-Mobile/" + BuildConfig.VERSION_NAME);
            int code = connection.getResponseCode();
            if (code >= 300 && code < 400) {
                String location = connection.getHeaderField("Location");
                connection.disconnect();
                if (location == null) {
                    throw new IllegalStateException("Redirection sans destination");
                }
                current = location;
                continue;
            }
            if (code != 200) {
                connection.disconnect();
                throw new IllegalStateException("Réponse " + code);
            }
            return connection;
        }
        throw new IllegalStateException("Trop de redirections");
    }

    private static byte[] readAll(HttpURLConnection connection) throws Exception {
        try (InputStream input = connection.getInputStream()) {
            java.io.ByteArrayOutputStream collected = new java.io.ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) != -1) {
                collected.write(buffer, 0, read);
            }
            return collected.toByteArray();
        } finally {
            connection.disconnect();
        }
    }
}
