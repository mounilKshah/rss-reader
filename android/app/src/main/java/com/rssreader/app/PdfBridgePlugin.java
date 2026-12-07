package com.rssreader.app;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

@CapacitorPlugin(name = "PdfBridge")
public class PdfBridgePlugin extends Plugin {

    private static final int CHUNK_SIZE = 65536;
    private static final int MAX_RANGE_BYTES = 1024 * 1024;

    private String resolveFilePath(String uriOrPath) {
        if (uriOrPath == null) return null;
        if (uriOrPath.startsWith("file://")) {
            return Uri.parse(uriOrPath).getPath();
        }
        return uriOrPath;
    }

    @PluginMethod
    public void computePartialSha256(PluginCall call) {
        String uri = call.getString("uri");
        String path = resolveFilePath(uri);
        if (path == null || path.isEmpty()) {
            call.reject("Missing file uri/path for partial SHA-256.");
            return;
        }

        File file = new File(path);
        if (!file.exists() || !file.isFile()) {
            call.reject("PDF file does not exist: " + path);
            return;
        }

        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            long size = raf.length();
            MessageDigest digest = MessageDigest.getInstance("SHA-256");

            int chunk = (int) Math.min(CHUNK_SIZE, size);
            if (chunk > 0) {
                byte[] buf = new byte[chunk];
                raf.readFully(buf);
                digest.update(buf);

                if (size > CHUNK_SIZE) {
                    raf.seek(size - chunk);
                    raf.readFully(buf);
                    digest.update(buf);
                }
            }

            byte[] sizeBytes = ByteBuffer.allocate(8)
                .order(ByteOrder.LITTLE_ENDIAN)
                .putLong(size)
                .array();
            digest.update(sizeBytes);

            byte[] hashBytes = digest.digest();
            StringBuilder hex = new StringBuilder(16);
            for (int i = 0; i < 8; i++) {
                hex.append(String.format("%02x", hashBytes[i] & 0xff));
            }

            JSObject ret = new JSObject();
            ret.put("hash", hex.toString());
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("Failed to compute partial SHA-256: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void readPdfRange(PluginCall call) {
        String uri = call.getString("uri");
        String path = resolveFilePath(uri);
        if (path == null || path.isEmpty()) {
            call.reject("Missing file uri/path for range read.");
            return;
        }

        File file = new File(path);
        if (!file.exists() || !file.isFile()) {
            call.reject("PDF file does not exist: " + path);
            return;
        }

        // Capacitor PluginCall.getLong() returns defaultValue when org.json parses <2^31 JS numbers as Integer.
        long offset = 0L;
        Object offsetObj = call.getData().opt("offset");
        if (offsetObj instanceof Number) {
            offset = Math.max(0L, ((Number) offsetObj).longValue());
        }

        int requestedLen = CHUNK_SIZE;
        Object lengthObj = call.getData().opt("length");
        if (lengthObj instanceof Number) {
            requestedLen = (int) Math.max(
                0L,
                Math.min(((Number) lengthObj).longValue(), (long) MAX_RANGE_BYTES)
            );
        }

        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            long fileLen = raf.length();
            if (offset >= fileLen || requestedLen == 0) {
                JSObject ret = new JSObject();
                ret.put("data", "");
                call.resolve(ret);
                return;
            }

            int toRead = (int) Math.min((long) requestedLen, fileLen - offset);
            byte[] buf = new byte[toRead];
            raf.seek(offset);
            raf.readFully(buf);

            JSObject ret = new JSObject();
            ret.put("data", Base64.encodeToString(buf, Base64.NO_WRAP));
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("Failed to read PDF byte range: " + ex.getMessage(), ex);
        }
    }

    private String queryDisplayName(Uri uri) {
        try (Cursor cursor = getContext().getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String name = cursor.getString(idx);
                    if (name != null && !name.trim().isEmpty()) {
                        return name.trim();
                    }
                }
            }
        } catch (Exception ignored) {
            // Fall through to path segment fallback
        }
        String last = uri.getLastPathSegment();
        return last != null && !last.trim().isEmpty()
            ? last.trim()
            : "document-" + System.currentTimeMillis() + ".pdf";
    }

    private String sanitizePdfFileName(String rawName) {
        String cleaned = rawName.replaceAll("[\\\\/]", "").replaceAll("^\\.+", "").trim();
        if (cleaned.isEmpty()) {
            cleaned = "document-" + System.currentTimeMillis() + ".pdf";
        }
        if (!cleaned.toLowerCase().endsWith(".pdf")) {
            cleaned = cleaned + ".pdf";
        }
        return cleaned;
    }

    private File resolveUniqueDestination(File dir, String baseName) {
        String stem = baseName.replaceAll("(?i)\\.pdf$", "");
        if (stem.isEmpty()) stem = "document";
        File candidate = new File(dir, stem + ".pdf");
        int counter = 1;
        while (candidate.exists()) {
            candidate = new File(dir, stem + "-" + counter + ".pdf");
            counter++;
        }
        return candidate;
    }

    @PluginMethod
    public void importPdfToFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(
            Intent.EXTRA_MIME_TYPES,
            new String[] { "application/pdf", "application/x-pdf", "application/octet-stream" }
        );
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

        if (intent.resolveActivity(getContext().getPackageManager()) == null) {
            Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
            fallback.addCategory(Intent.CATEGORY_OPENABLE);
            fallback.setType("application/pdf");
            startActivityForResult(call, fallback, "handleImportPdfResult");
            return;
        }

        startActivityForResult(call, intent, "handleImportPdfResult");
    }

    @ActivityCallback
    public void handleImportPdfResult(PluginCall call, ActivityResult result) {
        if (call == null) return;

        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject ret = new JSObject();
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }

        Uri sourceUri = result.getData().getData();
        String destDirParam = resolveFilePath(call.getString("destDir"));
        String syncFolder = call.getString("syncFolder", "rss-sync");
        if (syncFolder == null || syncFolder.trim().isEmpty()) {
            syncFolder = "rss-sync";
        }

        File destDir = destDirParam != null && !destDirParam.isEmpty()
            ? new File(destDirParam)
            : new File(
                Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS),
                syncFolder + "/pdfs"
            );

        if (!destDir.exists() && !destDir.mkdirs()) {
            call.reject("Unable to create destination directory: " + destDir.getAbsolutePath());
            return;
        }

        String fileName = sanitizePdfFileName(queryDisplayName(sourceUri));
        File destFile = resolveUniqueDestination(destDir, fileName);
        File tmpFile = new File(destDir, ".import-" + System.currentTimeMillis() + ".tmp");

        try (
            InputStream in = getContext().getContentResolver().openInputStream(sourceUri);
            FileOutputStream out = new FileOutputStream(tmpFile)
        ) {
            if (in == null) {
                call.reject("Unable to open selected PDF stream.");
                return;
            }
            byte[] buffer = new byte[CHUNK_SIZE];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            out.flush();
        } catch (Exception ex) {
            //noinspection ResultOfMethodCallIgnored
            tmpFile.delete();
            call.reject("Failed to import PDF: " + ex.getMessage(), ex);
            return;
        }

        if (!tmpFile.renameTo(destFile)) {
            // Fall back to direct stream copy if cross-mount/volume rename fails
            try (
                InputStream in = new FileInputStream(tmpFile);
                FileOutputStream out = new FileOutputStream(destFile)
            ) {
                byte[] buffer = new byte[CHUNK_SIZE];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                }
                out.flush();
            } catch (Exception ex) {
                //noinspection ResultOfMethodCallIgnored
                tmpFile.delete();
                call.reject("Failed to finalize imported PDF file: " + ex.getMessage(), ex);
                return;
            }
            //noinspection ResultOfMethodCallIgnored
            tmpFile.delete();
        }

        JSObject ret = new JSObject();
        ret.put("cancelled", false);
        ret.put("fileName", destFile.getName());
        ret.put("absoluteUri", Uri.fromFile(destFile).toString());
        ret.put("fileSize", destFile.length());
        ret.put("mtimeMs", destFile.lastModified());
        call.resolve(ret);
    }

    @PluginMethod
    public void shareFile(PluginCall call) {
        String uriParam = call.getString("uri");
        String path = resolveFilePath(uriParam);
        if (path == null || path.isEmpty()) {
            call.reject("Missing file uri/path for sharing.");
            return;
        }

        File file = new File(path);
        if (!file.exists() || !file.isFile()) {
            call.reject("File to share does not exist: " + path);
            return;
        }

        String mimeType = call.getString("mimeType", "text/xml");
        if (mimeType == null || mimeType.trim().isEmpty()) {
            mimeType = "text/xml";
        }
        String title = call.getString("title", file.getName());

        try {
            String authority = getContext().getPackageName() + ".fileprovider";
            Uri contentUri = FileProvider.getUriForFile(getContext(), authority, file);

            Intent sendIntent = new Intent(Intent.ACTION_SEND);
            sendIntent.setType(mimeType);
            sendIntent.putExtra(Intent.EXTRA_STREAM, contentUri);
            sendIntent.putExtra(Intent.EXTRA_SUBJECT, title);
            sendIntent.setClipData(ClipData.newRawUri("", contentUri));
            sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            Intent chooser = Intent.createChooser(sendIntent, title);
            if (getActivity() != null) {
                getActivity().startActivity(chooser);
            } else {
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(chooser);
            }

            JSObject ret = new JSObject();
            ret.put("shared", true);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("Failed to share file: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void pickTextFile(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(
            Intent.EXTRA_MIME_TYPES,
            new String[] {
                "text/xml",
                "application/xml",
                "text/x-opml",
                "application/octet-stream",
                "text/plain",
            }
        );
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

        if (intent.resolveActivity(getContext().getPackageManager()) == null) {
            Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
            fallback.addCategory(Intent.CATEGORY_OPENABLE);
            fallback.setType("*/*");
            startActivityForResult(call, fallback, "handlePickTextFileResult");
            return;
        }

        startActivityForResult(call, intent, "handlePickTextFileResult");
    }

    @ActivityCallback
    public void handlePickTextFileResult(PluginCall call, ActivityResult result) {
        if (call == null) return;

        if (
            result.getResultCode() != Activity.RESULT_OK ||
            result.getData() == null ||
            result.getData().getData() == null
        ) {
            JSObject ret = new JSObject();
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }

        Uri sourceUri = result.getData().getData();
        String displayName = queryDisplayName(sourceUri);

        try (
            InputStream in = getContext().getContentResolver().openInputStream(sourceUri);
            ByteArrayOutputStream out = new ByteArrayOutputStream()
        ) {
            if (in == null) {
                call.reject("Unable to open selected file stream.");
                return;
            }
            byte[] buffer = new byte[CHUNK_SIZE];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            String content = new String(out.toByteArray(), StandardCharsets.UTF_8);

            JSObject ret = new JSObject();
            ret.put("cancelled", false);
            ret.put("name", displayName);
            ret.put("content", content);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("Failed to read selected file: " + ex.getMessage(), ex);
        }
    }
}
