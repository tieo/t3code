package expo.modules.t3agentnotifications

import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.ResolvedDistributor

class T3AgentNotificationsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3AgentNotifications")

    Events("onServerPushChange")

    OnCreate {
      ServerPush.onChange = { instance -> sendEvent("onServerPushChange", mapOf("instance" to instance)) }
    }

    OnDestroy {
      ServerPush.onChange = null
    }

    Function("serverPushDistributors") {
      appContext.reactContext?.let { UnifiedPush.getDistributors(it) } ?: emptyList<String>()
    }

    Function("serverPushInstances") {
      appContext.reactContext?.let { ServerPush.instances(it) } ?: emptyList<String>()
    }

    Function("serverPushSetRenewal") { instance: String, renewUrl: String, token: String ->
      appContext.reactContext?.let { ServerPush.setRenewal(it, instance, renewUrl, token) }
    }

    Function("serverPushEndpoint") { instance: String ->
      appContext.reactContext?.let { ServerPush.endpoint(it, instance) }
    }

    // Resolves once the request reached a distributor; the endpoint arrives as onServerPushChange.
    AsyncFunction("serverPushRegister") {
        instance: String,
        vapid: String,
        label: String,
        scheme: String,
        promise: Promise
      ->
      val context = appContext.reactContext
      if (context == null) {
        promise.reject("ERR_NO_CONTEXT", "The app is not ready.", null)
        return@AsyncFunction
      }
      ServerPush.setScheme(context, scheme)
      val register = { found: Boolean ->
        if (found) {
          UnifiedPush.register(context, instance, label, vapid)
          promise.resolve(null)
        } else {
          promise.reject("ERR_NO_DISTRIBUTOR", "No push distributor is installed.", null)
        }
      }
      val activity = appContext.currentActivity
      when {
        UnifiedPush.getAckDistributor(context) != null -> register(true)
        // The connector asks the user to pick when several distributors are installed.
        activity != null -> UnifiedPush.tryUseCurrentOrDefaultDistributor(activity, register)
        else -> when (val resolved = UnifiedPush.resolveDefaultDistributor(context)) {
          is ResolvedDistributor.Found -> {
            UnifiedPush.saveDistributor(context, resolved.packageName)
            register(true)
          }
          else -> register(false)
        }
      }
    }

    Function("serverPushUnregister") { instance: String ->
      appContext.reactContext?.let {
        UnifiedPush.unregister(it, instance)
        ServerPush.removeEndpoint(it, instance)
      }
    }

    Function("configure") {
        deviceId: String,
        userId: String,
        scheme: String,
        ongoingEnabled: Boolean
      ->
      appContext.reactContext?.let {
        AgentNotifications.configure(it, deviceId, userId, scheme, ongoingEnabled)
      }
    }

    Function("clear") {
      appContext.reactContext?.let { AgentNotifications.clear(it) }
    }

    Function("showShowcaseActivity") { scheme: String, data: Map<String, String> ->
      appContext.reactContext?.let { AgentNotifications.showcase(it, scheme, data) }
    }

    Function("setThreadOnScreen") { path: String? ->
      AgentNotifications.setThreadOnScreen(path)
    }

    Function("openLiveUpdateSettings") {
      val context = appContext.reactContext
      if (context == null || Build.VERSION.SDK_INT < 36) {
        false
      } else {
        try {
          context.startActivity(
            Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS)
              .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
              .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          )
          true
        } catch (_: ActivityNotFoundException) {
          false
        }
      }
    }
  }
}
