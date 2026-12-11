package com.finkegabriel.surveyos;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.util.Log;

import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import com.garmin.android.connectiq.ConnectIQ;
import com.garmin.android.connectiq.IQApp;
import com.garmin.android.connectiq.IQDevice;
import com.garmin.android.connectiq.exception.InvalidStateException;
import com.garmin.android.connectiq.exception.ServiceUnavailableException;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Collection;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Capacitor plugin bridging offline Garmin Connect IQ BLE packets
 * (sent via Communications.transmit on the Instinct 2 Solar watch)
 * into the SurveyOS SvelteKit WebView context.
 */
@CapacitorPlugin(
    name = "GarminSync",
    permissions = {
        @Permission(
            alias = "bluetooth",
            strings = { Manifest.permission.BLUETOOTH_CONNECT }
        )
    }
)
public class GarminSyncPlugin extends Plugin {
    private static final String TAG = "GarminSyncPlugin";

    // Extracted from tutorial_3/garmin_app/manifest.xml (<iq:application id="...">)
    public static final String WATCH_APP_UUID = "8f169f83-595f-44a0-b376-ad6831e9ab7e";

    public static final String EVENT_WAYPOINT_RECEIVED = "garminWaypointReceived";
    public static final String EVENT_CONNECTION_STATE = "garminConnectionState";

    private ConnectIQ connectIq;
    private IQApp watchApp;
    private boolean sdkReady = false;
    private boolean initializing = false;
    private String lastStatus = "UNINITIALIZED";
    private String lastError = null;
    private final Set<Long> registeredDeviceIds = new HashSet<>();

    @Override
    public void load() {
        super.load();
        initializeConnectIq();
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (sdkReady && hasBluetoothConnectPermission()) {
            registerKnownDevices();
        }
    }

    @Override
    protected void handleOnDestroy() {
        shutdownConnectIq();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        call.resolve(buildStatusObject());
    }

    @PluginMethod
    public void reconnect(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !hasBluetoothConnectPermission()) {
            requestPermissionForAlias("bluetooth", call, "bluetoothPermissionCallback");
            return;
        }
        if (sdkReady && connectIq != null) {
            registerKnownDevices();
            call.resolve(buildStatusObject());
            return;
        }
        initializeConnectIq();
        call.resolve(buildStatusObject());
    }

    @PluginMethod
    public void exportGeoJson(PluginCall call) {
        String geojson = call.getString("geojson");
        if (geojson == null || geojson.isEmpty()) {
            call.reject("Missing geojson content");
            return;
        }
        String rawName = call.getString("filename", "garmin_waypoints.geojson");
        String safeName = (rawName == null || rawName.trim().isEmpty())
            ? "garmin_waypoints.geojson"
            : new File(rawName).getName();

        Context context = getContext();
        if (context == null) {
            call.reject("Android Context unavailable");
            return;
        }

        File outFile = new File(context.getCacheDir(), safeName);
        try (FileOutputStream fos = new FileOutputStream(outFile, false)) {
            fos.write(geojson.getBytes(StandardCharsets.UTF_8));
            fos.flush();
        } catch (IOException ex) {
            call.reject("Failed writing GeoJSON export: " + ex.getMessage(), ex);
            return;
        }

        Uri contentUri = FileProvider.getUriForFile(
            context,
            context.getPackageName() + ".fileprovider",
            outFile
        );
        Intent shareIntent = new Intent(Intent.ACTION_SEND);
        shareIntent.setType("application/geo+json");
        shareIntent.putExtra(Intent.EXTRA_STREAM, contentUri);
        shareIntent.putExtra(Intent.EXTRA_SUBJECT, safeName);
        shareIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

        Intent chooser = Intent.createChooser(shareIntent, "Export Garmin Waypoints GeoJSON");
        if (getActivity() != null) {
            getActivity().startActivity(chooser);
        } else {
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(chooser);
        }

        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("path", outFile.getAbsolutePath());
        call.resolve(res);
    }

    @PluginMethod
    public void openPwaImport(PluginCall call) {
        String url = call.getString("url");
        if (url == null || (!url.startsWith("https://") && !url.startsWith("http://"))) {
            call.reject("Invalid PWA URL");
            return;
        }
        Context context = getContext();
        if (context == null) {
            call.reject("Android Context unavailable");
            return;
        }

        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
        intent.addCategory(Intent.CATEGORY_BROWSABLE);
        try {
            if (getActivity() != null) {
                getActivity().startActivity(intent);
            } else {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(intent);
            }
            JSObject res = new JSObject();
            res.put("ok", true);
            call.resolve(res);
        } catch (Exception ex) {
            call.reject("Unable to open PWA URL: " + ex.getMessage(), ex);
        }
    }

    @PermissionCallback
    private void bluetoothPermissionCallback(PluginCall call) {
        if (getPermissionState("bluetooth") == PermissionState.GRANTED || hasBluetoothConnectPermission()) {
            if (sdkReady && connectIq != null) {
                registerKnownDevices();
            } else {
                initializeConnectIq();
            }
            call.resolve(buildStatusObject());
        } else {
            lastError = "BLUETOOTH_CONNECT permission denied";
            emitConnectionState();
            call.reject(lastError);
        }
    }

    private boolean hasBluetoothConnectPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return true;
        }
        return ContextCompat.checkSelfPermission(
            getContext(),
            Manifest.permission.BLUETOOTH_CONNECT
        ) == PackageManager.PERMISSION_GRANTED;
    }

    private synchronized void initializeConnectIq() {
        if (initializing || sdkReady) {
            return;
        }

        Context context = getContext();
        if (context == null) {
            lastStatus = "NO_CONTEXT";
            lastError = "Android Context unavailable during GarminSync load";
            return;
        }

        initializing = true;
        lastError = null;
        lastStatus = "INITIALIZING";
        emitConnectionState();

        try {
            connectIq = ConnectIQ.getInstance(context, ConnectIQ.IQConnectType.WIRELESS);
            watchApp = new IQApp(WATCH_APP_UUID);

            connectIq.initialize(context, true, new ConnectIQ.ConnectIQListener() {
                @Override
                public void onSdkReady() {
                    initializing = false;
                    sdkReady = true;
                    lastError = null;
                    lastStatus = "SDK_READY";
                    Log.i(TAG, "Connect IQ SDK ready; registering known devices");
                    registerKnownDevices();
                    emitConnectionState();
                }

                @Override
                public void onInitializeError(ConnectIQ.IQSdkErrorStatus errStatus) {
                    initializing = false;
                    sdkReady = false;
                    lastStatus = "INIT_ERROR";
                    lastError = errStatus != null ? errStatus.name() : "UNKNOWN_SDK_ERROR";
                    Log.e(TAG, "Connect IQ initialize error: " + lastError);
                    emitConnectionState();
                }

                @Override
                public void onSdkShutDown() {
                    initializing = false;
                    sdkReady = false;
                    registeredDeviceIds.clear();
                    lastStatus = "SHUTDOWN";
                    Log.i(TAG, "Connect IQ SDK shut down");
                    emitConnectionState();
                }
            });
        } catch (Throwable t) {
            initializing = false;
            sdkReady = false;
            lastStatus = "INIT_EXCEPTION";
            lastError = t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName();
            Log.e(TAG, "Failed to initialize Connect IQ SDK", t);
            emitConnectionState();
        }
    }

    private void registerKnownDevices() {
        if (!sdkReady || connectIq == null) {
            return;
        }
        if (watchApp == null) {
            watchApp = new IQApp(WATCH_APP_UUID);
        }

        try {
            List<IQDevice> devices = connectIq.getKnownDevices();
            if (devices == null || devices.isEmpty()) {
                lastStatus = "NO_PAIRED_DEVICES";
                Log.w(TAG, "No paired Garmin Connect IQ devices found");
                emitConnectionState();
                return;
            }

            boolean anyConnected = false;
            for (IQDevice device : devices) {
                if (device == null) {
                    continue;
                }

                long deviceId = device.getDeviceIdentifier();
                if (!registeredDeviceIds.contains(deviceId)) {
                    connectIq.registerForDeviceEvents(device, (iqDevice, status) -> {
                        Log.i(TAG, "Garmin device " + iqDevice.getFriendlyName() + " status=" + status);
                        if (status == IQDevice.IQDeviceStatus.CONNECTED) {
                            lastStatus = "CONNECTED";
                            lastError = null;
                        } else {
                            lastStatus = status != null ? status.name() : "UNKNOWN";
                        }
                        emitConnectionState();
                    });

                    connectIq.registerForAppEvents(device, watchApp, (iqDevice, iqApp, messageData, status) -> {
                        if (status != ConnectIQ.IQMessageStatus.SUCCESS) {
                            lastError = "Garmin BLE message error: " + (status != null ? status.name() : "UNKNOWN");
                            Log.w(TAG, lastError);
                            emitConnectionState();
                            return;
                        }
                        if (messageData == null || messageData.isEmpty()) {
                            return;
                        }
                        lastError = null;
                        for (Object item : messageData) {
                            JSObject payload = convertPayloadToJsObject(item, iqDevice);
                            if (payload != null) {
                                notifyListeners(EVENT_WAYPOINT_RECEIVED, payload, true);
                            }
                        }
                    });

                    registeredDeviceIds.add(deviceId);
                    Log.i(TAG, "Registered Connect IQ app events for device: " + device.getFriendlyName());
                }

                IQDevice.IQDeviceStatus currentStatus = connectIq.getDeviceStatus(device);
                if (currentStatus == IQDevice.IQDeviceStatus.CONNECTED) {
                    anyConnected = true;
                }
            }

            lastStatus = anyConnected ? "CONNECTED" : "WAITING_FOR_WATCH";
            emitConnectionState();
        } catch (SecurityException secEx) {
            lastStatus = "PERMISSION_REQUIRED";
            lastError = "Missing BLUETOOTH_CONNECT permission: " + secEx.getMessage();
            Log.w(TAG, lastError, secEx);
            emitConnectionState();
        } catch (InvalidStateException | ServiceUnavailableException ex) {
            lastStatus = "SERVICE_UNAVAILABLE";
            lastError = ex.getMessage() != null ? ex.getMessage() : ex.getClass().getSimpleName();
            Log.e(TAG, "Failed registering Garmin Connect IQ device events", ex);
            emitConnectionState();
        }
    }

    private void shutdownConnectIq() {
        if (connectIq == null) {
            return;
        }
        try {
            connectIq.unregisterAllForEvents();
        } catch (InvalidStateException ex) {
            Log.w(TAG, "Error unregistering Connect IQ listeners", ex);
        }
        try {
            Context context = getContext();
            if (context != null) {
                connectIq.shutdown(context);
            }
        } catch (InvalidStateException ex) {
            Log.w(TAG, "Error shutting down Connect IQ SDK", ex);
        } finally {
            sdkReady = false;
            initializing = false;
            registeredDeviceIds.clear();
        }
    }

    private JSObject buildStatusObject() {
        JSObject status = new JSObject();
        status.put("sdkReady", sdkReady);
        status.put("status", lastStatus);
        status.put("registeredDevices", registeredDeviceIds.size());
        status.put("watchAppUuid", WATCH_APP_UUID);
        if (lastError != null) {
            status.put("error", lastError);
        }
        return status;
    }

    private void emitConnectionState() {
        notifyListeners(EVENT_CONNECTION_STATE, buildStatusObject(), true);
    }

    private static JSObject convertPayloadToJsObject(Object rawItem, IQDevice device) {
        if (rawItem == null) {
            return null;
        }

        JSObject out = null;
        if (rawItem instanceof Map<?, ?>) {
            out = mapToJsObject((Map<?, ?>) rawItem);
        } else if (rawItem instanceof String) {
            String trimmed = ((String) rawItem).trim();
            if (trimmed.startsWith("{")) {
                try {
                    out = new JSObject(trimmed);
                } catch (JSONException ex) {
                    Log.w(TAG, "Failed parsing string payload as JSONObject", ex);
                }
            }
        }

        if (out == null) {
            return null;
        }

        if (!out.has("receivedAt")) {
            out.put("receivedAt", System.currentTimeMillis());
        }
        if (!out.has("device") || out.optString("device", "").isEmpty()) {
            String fallbackName = device != null && device.getFriendlyName() != null
                ? device.getFriendlyName()
                : "instinct2_solar";
            out.put("device", fallbackName);
        }
        return out;
    }

    private static JSObject mapToJsObject(Map<?, ?> map) {
        JSObject obj = new JSObject();
        for (Map.Entry<?, ?> entry : map.entrySet()) {
            if (entry.getKey() == null) {
                continue;
            }
            String key = String.valueOf(entry.getKey());
            obj.put(key, toJsonCompatibleValue(entry.getValue()));
        }
        return obj;
    }

    private static Object toJsonCompatibleValue(Object value) {
        if (value == null || value == JSONObject.NULL) {
            return JSONObject.NULL;
        }
        if (value instanceof Map<?, ?>) {
            return mapToJsObject((Map<?, ?>) value);
        }
        if (value instanceof Collection<?>) {
            JSArray arr = new JSArray();
            for (Object elem : (Collection<?>) value) {
                arr.put(toJsonCompatibleValue(elem));
            }
            return arr;
        }
        if (value.getClass().isArray()) {
            try {
                return new JSONArray(value);
            } catch (JSONException ignored) {
                // Fallback below
            }
        }
        if (value instanceof Number || value instanceof Boolean || value instanceof String) {
            return value;
        }
        return String.valueOf(value);
    }
}
