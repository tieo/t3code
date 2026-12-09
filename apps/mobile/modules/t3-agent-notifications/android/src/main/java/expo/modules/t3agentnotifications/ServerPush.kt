package expo.modules.t3agentnotifications

import android.content.Context
import androidx.core.app.NotificationManagerCompat
import android.net.Uri
import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/**
 * Receives a T3 Code server's own Web Push alerts through a UnifiedPush distributor (such as
 * the ntfy app), one registration per environment, so a self-hosted server reaches the phone
 * without a relay or Google services. The connector decrypts with keys it keeps per instance.
 */
class ServerPushService : PushService() {
  override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
    val keys = endpoint.pubKeySet
    if (keys == null) {
      // Without keys the server cannot encrypt for this device.
      ServerPush.saveFailure(this, instance, "NO_KEYS")
    } else {
      val previous = ServerPush.endpoint(this, instance)?.get("endpoint")
      ServerPush.saveEndpoint(this, instance, endpoint.url, keys.pubKey, keys.auth)
      // The app may be closed, so the receiver itself tells the server where to push now.
      if (previous != null && previous != endpoint.url) ServerPush.renewInBackground(this, instance)
    }
  }

  override fun onMessage(message: PushMessage, instance: String) {
    if (message.decrypted) ServerPush.receive(this, message.content)
  }

  override fun onRegistrationFailed(reason: FailedReason, instance: String) {
    ServerPush.saveFailure(this, instance, reason.name)
  }

  override fun onUnregistered(instance: String) {
    ServerPush.removeEndpoint(this, instance)
  }
}

object ServerPush {
  private const val STORE = "t3-server-push"
  private const val MAX_TITLE = 120
  private const val MAX_BODY = 608

  /** Told the instance whose endpoint or failure changed, while the JS module is alive. */
  @Volatile var onChange: ((String) -> Unit)? = null

  fun setScheme(context: Context, scheme: String) {
    prefs(context).edit().putString("scheme", scheme).apply()
  }

  /** Where and with what token [renew] moves this instance's subscription on the server. */
  fun setRenewal(context: Context, instance: String, renewUrl: String, token: String) {
    prefs(context).edit()
      .putString("renewUrl:$instance", renewUrl)
      .putString("renewToken:$instance", token)
      .apply()
  }

  /** Every environment this phone holds a registration for. */
  fun instances(context: Context): List<String> =
    prefs(context).all.keys.filter { it.startsWith("endpoint:") }.map { it.removePrefix("endpoint:") }

  fun renewInBackground(context: Context, instance: String) {
    val appContext = context.applicationContext
    Thread { renew(appContext, instance) }.start()
  }

  /**
   * Posts the current endpoint to the server (`WEB_PUSH_RENEW_PATH`). Returns the HTTP status,
   * or null when the server could not be reached; the app confirms again on its next start.
   */
  fun renew(context: Context, instance: String): Int? {
    val prefs = prefs(context)
    val renewUrl = prefs.getString("renewUrl:$instance", null) ?: return null
    val token = prefs.getString("renewToken:$instance", null) ?: return null
    val current = endpoint(context, instance) ?: return null
    val url = current["endpoint"] ?: return null
    val body = JSONObject()
      .put("renewToken", token)
      .put("endpoint", url)
      .put(
        "keys",
        JSONObject().put("p256dh", current["p256dh"]).put("auth", current["auth"])
      )
      .toString()
    return try {
      val connection = URL(renewUrl).openConnection() as HttpURLConnection
      connection.requestMethod = "POST"
      connection.instanceFollowRedirects = false
      connection.connectTimeout = 15_000
      connection.readTimeout = 15_000
      connection.doOutput = true
      connection.setRequestProperty("content-type", "application/json")
      connection.outputStream.use { it.write(body.toByteArray()) }
      val status = connection.responseCode
      connection.disconnect()
      // The server no longer knows this token: it dropped the subscription.
      if (status == 404) {
        prefs.edit().remove("renewUrl:$instance").remove("renewToken:$instance").apply()
      }
      status
    } catch (_: Exception) {
      null
    }
  }

  fun clear(context: Context) {
    prefs(context).edit().clear().apply()
  }

  fun saveEndpoint(context: Context, instance: String, url: String, p256dh: String, auth: String) {
    prefs(context).edit()
      .putString("endpoint:$instance", url)
      .putString("p256dh:$instance", p256dh)
      .putString("auth:$instance", auth)
      .remove("failure:$instance")
      .apply()
    onChange?.invoke(instance)
  }

  fun saveFailure(context: Context, instance: String, reason: String) {
    prefs(context).edit().putString("failure:$instance", reason).apply()
    onChange?.invoke(instance)
  }

  fun removeEndpoint(context: Context, instance: String) {
    prefs(context).edit()
      .remove("endpoint:$instance")
      .remove("p256dh:$instance")
      .remove("auth:$instance")
      .remove("failure:$instance")
      .remove("renewUrl:$instance")
      .remove("renewToken:$instance")
      .apply()
    onChange?.invoke(instance)
  }

  /** The endpoint and keys the distributor gave this instance, or its last failure. */
  fun endpoint(context: Context, instance: String): Map<String, String>? {
    val prefs = prefs(context)
    val failure = prefs.getString("failure:$instance", null)
    if (failure != null) return mapOf("failure" to failure)
    val url = prefs.getString("endpoint:$instance", null) ?: return null
    val p256dh = prefs.getString("p256dh:$instance", null) ?: return null
    val auth = prefs.getString("auth:$instance", null) ?: return null
    return mapOf("endpoint" to url, "p256dh" to p256dh, "auth" to auth)
  }

  /** Shows a server's decrypted `WebPushMessage` (contracts/webPush.ts) as a thread alert. */
  fun receive(context: Context, content: ByteArray) {
    val message = try {
      JSONObject(String(content, Charsets.UTF_8))
    } catch (_: Exception) {
      return
    }
    if (message.optInt("version") != 1) return
    val environmentId = message.optString("environmentId")
    val threadId = message.optString("threadId")
    val title = message.optString("title")
    val group = message.optString("group")
    val at = message.optLong("at", -1)
    if (environmentId.isEmpty() || threadId.isEmpty() || title.isEmpty() || group.isEmpty() || at < 0) {
      return
    }
    // A server this phone no longer lists, whose subscription outlived its removal.
    if (prefs(context).getString("endpoint:$environmentId", null) == null) return
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
    val path = "/threads/${Uri.encode(environmentId)}/${Uri.encode(threadId)}"
    if (AgentNotifications.threadIsOnScreen(path)) return
    AgentNotifications.postThreadAlert(
      context,
      prefs(context).getString("scheme", null) ?: "t3code",
      title.take(MAX_TITLE),
      message.optString("body").take(MAX_BODY),
      group,
      path,
      at
    )
  }

  private fun prefs(context: Context) = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
}
