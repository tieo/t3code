package expo.modules.t3agentnotifications

import android.app.Notification
import androidx.lifecycle.Lifecycle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 36], manifest = Config.NONE)
class ServerPushTest : AgentNotificationsFixture() {
  @Before
  fun useDevScheme() {
    ServerPush.clear(context)
    ServerPush.setScheme(context, "t3code-dev")
    ServerPush.saveEndpoint(context, "env 1", "https://ntfy.sh/upA?up=1", "P".repeat(87), "a".repeat(22))
  }

  private fun push(
    thread: String = "thread",
    title: String = "Thread completed",
    body: String = "Fix the login redirect",
    at: Long = System.currentTimeMillis(),
    environment: String = "env 1",
  ) = """
    {"version":1,"kind":"completion","environmentId":"$environment","threadId":"$thread",
     "title":"$title","body":"$body","path":"/env%201/$thread","tag":"0123456789abcdef",
     "group":"[\"$environment\",\"$thread\"]","at":$at}
  """.trimIndent().toByteArray()

  @Test
  fun backgroundPushShowsAnAlertThatOpensItsThread() {
    ServerPush.receive(context, push())

    val alert = manager.activeNotifications.single()
    assertEquals("Thread completed", alert.notification.extras.getString(Notification.EXTRA_TITLE))
    assertEquals(
      "Fix the login redirect",
      alert.notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    )
    assertEquals(
      "t3code-dev://threads/env%201/thread",
      shadowOf(alert.notification.contentIntent).savedIntent.data.toString()
    )
  }

  @Test
  fun aNewerPushForTheSameThreadReplacesTheOlderOne() {
    ServerPush.receive(context, push(title = "Input needed"))
    ServerPush.receive(context, push(title = "Thread completed"))

    assertEquals(
      "Thread completed",
      manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TITLE)
    )
  }

  @Test
  fun pushesForTwoThreadsShowSideBySide() {
    ServerPush.receive(context, push(thread = "a"))
    ServerPush.receive(context, push(thread = "b"))

    assertEquals(2, manager.activeNotifications.count { it.tag.startsWith("t3-agent-alert-thread:") })
  }

  @Test
  fun pushForTheThreadOnScreenShowsNothing() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.setThreadOnScreen("/threads/env%201/thread")

    ServerPush.receive(context, push())

    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun pushForAnotherThreadWhileTheAppIsOpenStillShows() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.setThreadOnScreen("/threads/env%201/other")

    ServerPush.receive(context, push())

    assertEquals(1, manager.activeNotifications.size)
  }

  @Test
  fun aLatePushOlderThanTheShownAlertIsDropped() {
    val now = System.currentTimeMillis()
    ServerPush.receive(context, push(title = "Thread completed", at = now))
    ServerPush.receive(context, push(title = "Input needed", at = now - 60_000))

    assertEquals(
      "Thread completed",
      manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TITLE)
    )
  }

  @Test
  fun theRelayAndTheServerAnnouncingOneEventShowOneAlert() {
    ServerPush.saveEndpoint(context, "environment", "https://ntfy.sh/upB?up=1", "P".repeat(87), "b".repeat(22))
    ServerPush.receive(context, push(environment = "environment"))
    // The relay's FCM push for the same thread (fixture's alert_group is "environment/thread").
    AgentNotifications.receive(
      context,
      update("relay-alert", false) + ("alert_group" to "[\"environment\",\"thread\"]")
    )

    val alerts = manager.activeNotifications.filter { it.tag.startsWith("t3-agent-alert") }
    assertEquals(1, alerts.size)
    assertEquals("t3-agent-alert-thread:[\"environment\",\"thread\"]", alerts.single().tag)
  }

  @Test
  fun pushesForAnEnvironmentThisPhoneNoLongerListsShowNothing() {
    ServerPush.removeEndpoint(context, "env 1")

    ServerPush.receive(context, push())

    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun malformedOrUnknownPushesShowNothing() {
    ServerPush.receive(context, "not json".toByteArray())
    ServerPush.receive(context, """{"version":2,"title":"x","body":"y"}""".toByteArray())
    ServerPush.receive(
      context,
      """{"version":1,"title":"x","body":"y","environmentId":"","threadId":"t","tag":"t"}"""
        .toByteArray()
    )

    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun endpointsAreKeptPerEnvironmentUntilUnregistered() {
    ServerPush.saveEndpoint(context, "env-a", "https://ntfy.sh/upA?up=1", "P".repeat(87), "a".repeat(22))
    ServerPush.saveEndpoint(context, "env-b", "https://ntfy.sh/upB?up=1", "Q".repeat(87), "b".repeat(22))

    assertEquals("https://ntfy.sh/upA?up=1", ServerPush.endpoint(context, "env-a")?.get("endpoint"))
    ServerPush.removeEndpoint(context, "env-a")
    assertNull(ServerPush.endpoint(context, "env-a"))
    assertEquals("b".repeat(22), ServerPush.endpoint(context, "env-b")?.get("auth"))
    assertEquals(setOf("env 1", "env-b"), ServerPush.instances(context).toSet())
  }
}
