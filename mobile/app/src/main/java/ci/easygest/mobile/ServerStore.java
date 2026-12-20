package ci.easygest.mobile;

import android.content.Context;
import android.content.SharedPreferences;

/** How the phone is used, and the addresses remembered for each mode. */
final class ServerStore {

    private static final String PREFS = "easygest";
    private static final String KEY_URL = "server_url";
    private static final String KEY_MODE = "mode";
    private static final String KEY_SELL_URL = "sell_url";

    /** Selling on the till served by the shop computer. */
    static final String MODE_SELL = "sell";
    /** Reading the sales copy from anywhere. */
    static final String MODE_FOLLOW = "follow";
    /** Selling with everything kept inside the phone. */
    static final String MODE_STANDALONE = "standalone";

    /** Online EasyGest server: reads the sales copy pushed by the shop. */
    static final String CENTRAL_URL = "https://easygest-central.vercel.app";

    /** Page a phone opens to consult the sales from anywhere. */
    static final String CENTRAL_MOBILE_URL = CENTRAL_URL + "/mobile";

    /** The autonomous till, bundled inside the application. */
    static final String STANDALONE_URL = "file:///android_asset/standalone/index.html";

    private ServerStore() {
    }

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Migrate the single-address memory of older versions once. */
    private static void migrate(Context context) {
        SharedPreferences prefs = prefs(context);
        String legacy = prefs.getString(KEY_URL, null);
        if (legacy == null) {
            return;
        }
        SharedPreferences.Editor editor = prefs.edit().remove(KEY_URL);
        if (legacy.startsWith(CENTRAL_URL)) {
            if (!prefs.contains(KEY_MODE)) {
                editor.putString(KEY_MODE, MODE_FOLLOW);
            }
        } else {
            if (!prefs.contains(KEY_SELL_URL)) {
                editor.putString(KEY_SELL_URL, legacy);
            }
            if (!prefs.contains(KEY_MODE)) {
                editor.putString(KEY_MODE, MODE_SELL);
            }
        }
        editor.apply();
    }

    static String mode(Context context) {
        migrate(context);
        return prefs(context).getString(KEY_MODE, null);
    }

    /** The page the active mode opens, or null when nothing is configured. */
    static String url(Context context) {
        migrate(context);
        String mode = prefs(context).getString(KEY_MODE, null);
        if (MODE_FOLLOW.equals(mode)) {
            return CENTRAL_MOBILE_URL;
        }
        if (MODE_STANDALONE.equals(mode)) {
            return STANDALONE_URL;
        }
        if (MODE_SELL.equals(mode)) {
            return prefs(context).getString(KEY_SELL_URL, null);
        }
        return null;
    }

    static String sellUrl(Context context) {
        migrate(context);
        return prefs(context).getString(KEY_SELL_URL, null);
    }

    static void saveSell(Context context, String url) {
        prefs(context).edit().putString(KEY_SELL_URL, url).putString(KEY_MODE, MODE_SELL).apply();
    }

    /** Switching modes never erases the other mode's settings. */
    static void setMode(Context context, String mode) {
        prefs(context).edit().putString(KEY_MODE, mode).apply();
    }

    /**
     * Accepts "192.168.1.20", "192.168.1.20:8000", "easygest.mondomaine.com"
     * or a full URL. A bare IP is the computer on the local network (http, port
     * 8000 by default); a bare domain name is the online server, reached over
     * https on the standard port.
     */
    static String normalise(String input) {
        String value = input == null ? "" : input.trim();
        if (value.isEmpty()) {
            return null;
        }
        boolean hadScheme = value.startsWith("http://") || value.startsWith("https://");
        if (!hadScheme) {
            value = (isLocalAddress(value) ? "http://" : "https://") + value;
        }
        while (value.endsWith("/")) {
            value = value.substring(0, value.length() - 1);
        }
        String host = value.substring(value.indexOf("://") + 3);
        if (value.startsWith("http://") && !host.contains(":")) {
            value = value + ":8000";
        }
        return value;
    }

    /** An IP address or "localhost": the EasyGest computer on this network. */
    private static boolean isLocalAddress(String value) {
        String host = value.split("/")[0].split(":")[0];
        return host.equalsIgnoreCase("localhost")
                || host.matches("\\d{1,3}(\\.\\d{1,3}){3}");
    }
}
