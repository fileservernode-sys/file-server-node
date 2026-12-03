package net.remotenode.fileserver

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Environment
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.io.File

/**
 * RemoteNode Native Android Persistent Foreground Service
 * Phase APP-R1.11 Hardened: Authoritative server lifecycle owner and persistent supervisor.
 */
class RemoteNodeServerService : Service() {

    companion object {
        const val CHANNEL_ID = "remotenode_server_channel"
        // Use a dedicated notification ID distinct from PlatformSupervisorService.NOTIFICATION_ID (9001)
        // so stopping this legacy trampoline NEVER cancels the active supervisor notification (Phase 21.7.1).
        const val NOTIFICATION_ID = 9002

        @Volatile
        var isForegroundOwner: Boolean = false
            private set

        const val ACTION_START_SERVER = "net.remotenode.fileserver.ACTION_START_SERVER"
        const val ACTION_STOP_SERVER = "net.remotenode.fileserver.ACTION_STOP_SERVER"
        const val ACTION_RESTART_SERVER = "net.remotenode.fileserver.ACTION_RESTART_SERVER"
        const val ACTION_SET_CREDENTIALS = "net.remotenode.fileserver.ACTION_SET_CREDENTIALS"
        const val ACTION_START_TUNNEL = "net.remotenode.fileserver.ACTION_START_TUNNEL"
        const val ACTION_STOP_TUNNEL = "net.remotenode.fileserver.ACTION_STOP_TUNNEL"
        const val ACTION_KEEPALIVE_PULSE = "net.remotenode.fileserver.ACTION_KEEPALIVE_PULSE"

        const val EXTRA_PORT = "extra_port"
        const val EXTRA_STORAGE_PATH = "extra_storage_path"
        const val EXTRA_USERNAME = "extra_username"
        const val EXTRA_PASSWORD = "extra_password"
        const val EXTRA_DEVICE_ID = "extra_device_id"
        const val EXTRA_SESSION_TOKEN = "extra_session_token"
        const val EXTRA_API_BASE_URL = "extra_api_base_url"
        const val EXTRA_GATEWAY_WS_URL = "extra_gateway_ws_url"
        const val EXTRA_DEVICE_CREDENTIAL = "extra_device_credential"

        private const val PREFS_NAME = "net.remotenode.server_prefs"
        private const val KEY_SERVER_ENABLED = "server_enabled"
        private const val KEY_TUNNEL_ENABLED = "tunnel_enabled"
        private const val KEY_PORT = "server_port"
        private const val KEY_STORAGE_PATH = "storage_path"
        private const val KEY_ADMIN_USER = "admin_user"
        private const val KEY_ADMIN_PASS = "admin_pass"
        private const val KEY_DEVICE_ID = "tunnel_device_id"
        private const val KEY_SESSION_TOKEN = "tunnel_session_token"
        private const val KEY_API_BASE_URL = "tunnel_api_base_url"
        private const val KEY_GATEWAY_WS_URL = "tunnel_gateway_ws_url"

        // Authoritative Singleton Local Server Engine instance
        val engine = LocalServerEngine()
        val tunnelManager = RemoteNodeTunnelManager

        var isServiceRunning: Boolean
            get() = PlatformSupervisorService.isStorageActive
            set(_) {
                // Authoritative state is owned exclusively by PlatformSupervisorService.
                // Discard legacy local assignments to prevent stale state drift (Phase 21.5.1.1).
            }

        var currentServerState: String
            get() = PlatformSupervisorService.storageServerState
            set(_) {
                // Authoritative state is owned exclusively by PlatformSupervisorService.
            }

        var activePort: Int
            get() = PlatformSupervisorService.activePort
            set(_) {
                // Authoritative state is owned exclusively by PlatformSupervisorService.
            }

        fun getDesiredServerEnabled(context: Context): Boolean {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            return prefs.getBoolean(KEY_SERVER_ENABLED, false)
        }

        fun setDesiredServerEnabled(context: Context, enabled: Boolean) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putBoolean(KEY_SERVER_ENABLED, enabled).apply()
        }

        fun getDesiredTunnelEnabled(context: Context): Boolean {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            return prefs.getBoolean(KEY_TUNNEL_ENABLED, false)
        }

        fun setDesiredTunnelEnabled(context: Context, enabled: Boolean) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putBoolean(KEY_TUNNEL_ENABLED, enabled).apply()
        }

        fun persistTunnelConfig(
            context: Context,
            deviceId: String,
            sessionToken: String,
            apiBaseUrl: String,
            gatewayWsUrl: String,
            deviceCredential: String? = null
        ) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit()
                .putString(KEY_DEVICE_ID, deviceId)
                .putString(KEY_SESSION_TOKEN, sessionToken)
                .putString(KEY_API_BASE_URL, apiBaseUrl)
                .putString(KEY_GATEWAY_WS_URL, gatewayWsUrl)
                .putBoolean(KEY_TUNNEL_ENABLED, true)
                .apply()
            if (!deviceCredential.isNullOrEmpty()) {
                net.remotenode.fileserver.security.AndroidSecureStorage.writeKv(context, "device_credential", deviceCredential)
            }
        }

        fun getPersistedTunnelConfig(context: Context): Map<String, String?> {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            return mapOf(
                "deviceId" to prefs.getString(KEY_DEVICE_ID, null),
                "sessionToken" to prefs.getString(KEY_SESSION_TOKEN, null),
                "apiBaseUrl" to prefs.getString(KEY_API_BASE_URL, null),
                "gatewayWsUrl" to prefs.getString(KEY_GATEWAY_WS_URL, null),
                "deviceCredential" to net.remotenode.fileserver.security.AndroidSecureStorage.readKv(context, "device_credential")
            )
        }

        fun clearPersistedCredentials(context: Context) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit()
                .remove(KEY_SESSION_TOKEN)
                .remove(KEY_DEVICE_ID)
                .remove(KEY_API_BASE_URL)
                .remove(KEY_GATEWAY_WS_URL)
                .putBoolean(KEY_TUNNEL_ENABLED, false)
                .apply()
            net.remotenode.fileserver.security.AndroidSecureStorage.deleteKv(context, "device_credential")
            RemoteNodeTunnelManager.stopTunnel()
        }

        fun getPersistedPort(context: Context): Int {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val port = prefs.getInt(KEY_PORT, 8080)
            return if (port in 1024..65535) port else 8080
        }

        fun persistPort(context: Context, port: Int) {
            val validPort = if (port in 1024..65535) port else 8080
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putInt(KEY_PORT, validPort).apply()
        }

        fun getPersistedStoragePath(context: Context): String {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val saved = prefs.getString(KEY_STORAGE_PATH, null)
            if (!saved.isNullOrBlank()) {
                val f = File(saved)
                if (f.exists() || f.mkdirs()) {
                    return f.absolutePath
                }
            }
            val defaultDownloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
            if (!defaultDownloads.exists()) {
                defaultDownloads.mkdirs()
            }
            return defaultDownloads.absolutePath
        }

        fun persistStoragePath(context: Context, path: String) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putString(KEY_STORAGE_PATH, path).apply()
        }

        fun purgeStorageFolder(context: Context): Int {
            return try {
                val path = getPersistedStoragePath(context)
                val dir = File(path)
                var count = 0
                if (dir.exists() && dir.isDirectory) {
                    val files = dir.listFiles()
                    if (files != null) {
                        for (f in files) {
                            if (f.isDirectory) {
                                count += deleteDirectoryRecursively(f)
                            } else {
                                if (f.delete()) count++
                            }
                        }
                    }
                }
                count
            } catch (_: Exception) {
                0
            }
        }

        private fun deleteDirectoryRecursively(dir: File): Int {
            var count = 0
            val files = dir.listFiles()
            if (files != null) {
                for (f in files) {
                    if (f.isDirectory) {
                        count += deleteDirectoryRecursively(f)
                    } else {
                        if (f.delete()) count++
                    }
                }
            }
            if (dir.delete()) count++
            return count
        }
        /**
         * Translates legacy RemoteNodeServerService intents into PlatformSupervisorService intents (Phase 21.7.2).
         * Returns null when the action is handled inline (e.g., ACTION_SET_CREDENTIALS).
         */
        internal fun buildForwardingIntent(context: Context, legacyIntent: Intent?): Intent? {
            if (legacyIntent == null) {
                val desired = getDesiredServerEnabled(context)
                val tunnelDesired = getDesiredTunnelEnabled(context)
                if (!desired && !tunnelDesired) {
                    return null
                }
                return Intent(context, PlatformSupervisorService::class.java).apply {
                    action = PlatformSupervisorService.ACTION_START_STORAGE
                    putExtra(PlatformSupervisorService.EXTRA_PORT, getPersistedPort(context))
                }
            }

            val action = legacyIntent.action ?: ACTION_START_SERVER
            if (action == ACTION_SET_CREDENTIALS) {
                val user = legacyIntent.getStringExtra(EXTRA_USERNAME)
                val pass = legacyIntent.getStringExtra(EXTRA_PASSWORD)
                if (user != null && pass != null) {
                    engine.setCredentials(user, pass)
                }
                return null
            }

            return Intent(context, PlatformSupervisorService::class.java).apply {
                when (action) {
                    ACTION_START_SERVER -> {
                        this.action = PlatformSupervisorService.ACTION_START_STORAGE
                        putExtra(PlatformSupervisorService.EXTRA_PORT, legacyIntent.getIntExtra(EXTRA_PORT, getPersistedPort(context)))
                        legacyIntent.getStringExtra(EXTRA_STORAGE_PATH)?.let { putExtra(PlatformSupervisorService.EXTRA_STORAGE_PATH, it) }
                        legacyIntent.getStringExtra(EXTRA_USERNAME)?.let { putExtra(PlatformSupervisorService.EXTRA_USERNAME, it) }
                        legacyIntent.getStringExtra(EXTRA_PASSWORD)?.let { putExtra(PlatformSupervisorService.EXTRA_PASSWORD, it) }
                    }
                    ACTION_STOP_SERVER -> {
                        this.action = PlatformSupervisorService.ACTION_STOP_STORAGE
                    }
                    ACTION_RESTART_SERVER -> {
                        this.action = PlatformSupervisorService.ACTION_RESTART_STORAGE
                        putExtra(PlatformSupervisorService.EXTRA_PORT, legacyIntent.getIntExtra(EXTRA_PORT, activePort))
                        legacyIntent.getStringExtra(EXTRA_STORAGE_PATH)?.let { putExtra(PlatformSupervisorService.EXTRA_STORAGE_PATH, it) }
                    }
                    ACTION_START_TUNNEL -> {
                        this.action = PlatformSupervisorService.ACTION_START_TUNNEL
                        putExtra(PlatformSupervisorService.EXTRA_DEVICE_ID, legacyIntent.getStringExtra(EXTRA_DEVICE_ID))
                        putExtra(PlatformSupervisorService.EXTRA_SESSION_TOKEN, legacyIntent.getStringExtra(EXTRA_SESSION_TOKEN))
                        putExtra(PlatformSupervisorService.EXTRA_API_BASE_URL, legacyIntent.getStringExtra(EXTRA_API_BASE_URL))
                        putExtra(PlatformSupervisorService.EXTRA_GATEWAY_WS_URL, legacyIntent.getStringExtra(EXTRA_GATEWAY_WS_URL))
                        legacyIntent.getStringExtra(EXTRA_DEVICE_CREDENTIAL)?.let { putExtra(PlatformSupervisorService.EXTRA_DEVICE_CREDENTIAL, it) }
                    }
                    ACTION_STOP_TUNNEL -> {
                        this.action = PlatformSupervisorService.ACTION_STOP_TUNNEL
                    }
                    ACTION_KEEPALIVE_PULSE -> {
                        this.action = PlatformSupervisorService.ACTION_KEEPALIVE_PULSE
                    }
                    else -> {
                        this.action = action
                    }
                }
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        isForegroundOwner = false
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Legacy trampoline only: never retain foreground ownership, WakeLocks, WifiLocks, alarms, or receivers.
        val supervisorIntent = buildForwardingIntent(this, intent)
        if (supervisorIntent != null) {
            val supAction = supervisorIntent.action
            try {
                if (supAction == PlatformSupervisorService.ACTION_START_STORAGE ||
                    supAction == PlatformSupervisorService.ACTION_RESTART_STORAGE ||
                    supAction == PlatformSupervisorService.ACTION_START_TUNNEL
                ) {
                    ContextCompat.startForegroundService(this, supervisorIntent)
                } else {
                    startService(supervisorIntent)
                }
            } catch (e: Exception) {
                android.util.Log.w("RemoteNodeServerService", "Failed forwarding intent to supervisor: ${e.message}")
            }
        }

        // Satisfy Android O+ trampoline contract if an external caller invoked startForegroundService(),
        // then immediately demote and exit cleanly without holding notification 9001 or foreground ownership.
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val notif = buildTrampolineNotification()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    ServiceCompat.startForeground(this, NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
                } else {
                    startForeground(NOTIFICATION_ID, notif)
                }
            }
        } catch (_: Exception) {}

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        } catch (_: Exception) {}
        isForegroundOwner = false
        stopSelf(startId)
        return START_NOT_STICKY
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "ZdexCloud Compatibility Channel",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Transient handoff channel for legacy service intents"
                setShowBadge(false)
            }
            val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            notificationManager.createNotificationChannel(channel)
        }
    }

    private fun buildTrampolineNotification(): Notification {
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("ZdexCloud")
            .setContentText("Handing off to PlatformSupervisorService")
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build()
    }

    override fun onDestroy() {
        isForegroundOwner = false
        super.onDestroy()
        // Storage engine lifecycle is owned exclusively by PlatformSupervisorService (Phase 21.5.1 / 21.7.1 / 21.7.2).
        // Never stop LocalServerEngine or claim foreground ownership here.
    }
}
