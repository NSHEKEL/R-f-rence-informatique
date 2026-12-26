package ci.easygest.mobile;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.OutputStream;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Bridge d'impression thermique Bluetooth ESC/POS pour l'application autonome.
 *
 * Le WebView appelle :
 *   EasyGestPrinter.isAvailable()          -> boolean
 *   EasyGestPrinter.hasPermission()        -> boolean
 *   EasyGestPrinter.listPrinters()         -> JSON [{name, address}]
 *   EasyGestPrinter.print(address, base64) -> impression en tâche de fond,
 *        puis callback JS window.easygestPrintDone("ok") ou ("error: ...")
 *
 * L'impression ne bloque jamais le fil d'interface : le socket SPP peut
 * mettre plusieurs secondes à expirer quand l'imprimante est éteinte.
 */
public class BluetoothPrinterBridge {

    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");

    /** Décide si la page courante a le droit d'utiliser l'imprimante. */
    public interface Guard {
        boolean allowed();
    }

    private final Context ctx;
    private final Guard guard;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile WebView webView;

    public BluetoothPrinterBridge(Context ctx, Guard guard) {
        this.ctx = ctx.getApplicationContext();
        this.guard = guard;
    }

    public void attach(WebView view) {
        this.webView = view;
    }

    // Le pont n'existe que pour la caisse autonome embarquée : une page
    // distante compromise ne doit ni lire les appareils appairés ni envoyer
    // des octets à un périphérique série. Même règle que StoreBridge.
    private boolean pageAllowed() {
        return guard == null || guard.allowed();
    }

    @JavascriptInterface
    public boolean isAvailable() {
        return pageAllowed() && BluetoothAdapter.getDefaultAdapter() != null;
    }

    @JavascriptInterface
    public boolean hasPermission() {
        if (!pageAllowed()) return false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        return ctx.checkSelfPermission(android.Manifest.permission.BLUETOOTH_CONNECT)
                == PackageManager.PERMISSION_GRANTED;
    }

    @JavascriptInterface
    public String listPrinters() {
        JSONArray out = new JSONArray();
        if (!pageAllowed()) return out.toString();
        BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
        if (adapter == null) return out.toString();
        if (!hasPermission()) return out.toString();
        try {
            if (!adapter.isEnabled()) return out.toString();
            for (BluetoothDevice dev : adapter.getBondedDevices()) {
                String name;
                try {
                    name = dev.getName();
                } catch (SecurityException se) {
                    continue;
                }
                try {
                    JSONObject o = new JSONObject();
                    o.put("name", name == null ? dev.getAddress() : name);
                    o.put("address", dev.getAddress());
                    out.put(o);
                } catch (org.json.JSONException je) {
                    // ne peut pas arriver avec des chaînes simples, mais le
                    // compilateur exige le catch
                }
            }
        } catch (SecurityException ignored) {
        }
        return out.toString();
    }

    @JavascriptInterface
    public void print(final String address, final String base64Data) {
        if (!pageAllowed()) return;
        executor.execute(() -> {
            String result = doPrint(address, base64Data);
            String js = "window.easygestPrintDone && window.easygestPrintDone("
                    + JSONObject.quote(result) + ")";
            mainHandler.post(() -> {
                WebView view = webView;
                if (view != null) view.evaluateJavascript(js, null);
            });
        });
    }

    private String doPrint(String address, String base64Data) {
        BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
        if (adapter == null) return "error:Ce téléphone n'a pas de Bluetooth";
        if (!hasPermission()) return "error:L'autorisation Bluetooth n'est pas accordée";
        if (!adapter.isEnabled()) return "error:Le Bluetooth est éteint — active-le et réessaie";

        BluetoothSocket socket = null;
        try {
            byte[] data = Base64.decode(base64Data, Base64.DEFAULT);
            BluetoothDevice device = adapter.getRemoteDevice(address);
            try {
                adapter.cancelDiscovery();
            } catch (SecurityException ignored) {
            }
            socket = device.createRfcommSocketToServiceRecord(SPP_UUID);
            socket.connect();
            OutputStream out = socket.getOutputStream();
            // Envoi par petits blocs : certaines imprimantes thermiques
            // perdent des octets quand le tampon est rempli trop vite.
            int offset = 0;
            while (offset < data.length) {
                int chunk = Math.min(512, data.length - offset);
                out.write(data, offset, chunk);
                out.flush();
                offset += chunk;
                Thread.sleep(40);
            }
            Thread.sleep(250);
            return "ok";
        } catch (SecurityException se) {
            return "error:L'autorisation Bluetooth n'est pas accordée";
        } catch (Exception e) {
            return "error:Imprimante injoignable — vérifie qu'elle est allumée et appairée";
        } finally {
            if (socket != null) {
                try {
                    socket.close();
                } catch (Exception ignored) {
                }
            }
        }
    }
}
