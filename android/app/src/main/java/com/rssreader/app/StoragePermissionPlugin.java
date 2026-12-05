package com.rssreader.app;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "StoragePermission")
public class StoragePermissionPlugin extends Plugin {

    private JSObject buildStatus() {
        boolean requiresAllFilesAccess = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R;
        boolean granted = !requiresAllFilesAccess || Environment.isExternalStorageManager();
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        ret.put("requiresAllFilesAccess", requiresAllFilesAccess);
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        return ret;
    }

    @PluginMethod
    public void checkAllFilesAccess(PluginCall call) {
        call.resolve(buildStatus());
    }

    @PluginMethod
    public void requestAllFilesAccess(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R || Environment.isExternalStorageManager()) {
            call.resolve(buildStatus());
            return;
        }

        Intent intent = new Intent(
            Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
            Uri.parse("package:" + getContext().getPackageName())
        );

        try {
            if (intent.resolveActivity(getContext().getPackageManager()) != null) {
                startActivityForResult(call, intent, "allFilesAccessResult");
                return;
            }
        } catch (ActivityNotFoundException ignored) {
            // Fall through to general All Files Access settings screen
        }

        try {
            Intent fallbackIntent = new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION);
            startActivityForResult(call, fallbackIntent, "allFilesAccessResult");
        } catch (ActivityNotFoundException ex) {
            call.reject("Unable to open Android All files access settings: " + ex.getMessage(), ex);
        }
    }

    @ActivityCallback
    private void allFilesAccessResult(PluginCall call, ActivityResult result) {
        if (call != null) {
            call.resolve(buildStatus());
        }
    }
}
