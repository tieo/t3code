import { assert, it } from "@effect/vitest";

import { isPushServiceEndpoint } from "./webPush.ts";

it("takes subscriptions only at public HTTPS push services", () => {
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc:def",
    "https://updates.push.services.mozilla.com/wpush/v2/x",
    "https://web.push.apple.com/QH",
    "https://wns2-db5p.notify.windows.com/w/?token=x",
    "https://ntfy.sh/upAbC123?up=1",
    "https://push.example.org/up/abc",
  ]) {
    assert.isTrue(isPushServiceEndpoint(endpoint), endpoint);
  }
  for (const endpoint of [
    "https://localhost/push",
    "https://localhost./push",
    "https://printer.local./push",
    "https://nas/push",
    "https://nas.internal/push",
    "https://printer.local/push",
    "https://router.home.arpa/push",
    "https://1.2.3.4/push",
    "https://[::1]/push",
    "https://user:pw@ntfy.sh/up1",
    "https://fcm.googleapis.com:8443/x",
    "http://fcm.googleapis.com/x",
    "not a url",
  ]) {
    assert.isFalse(isPushServiceEndpoint(endpoint), endpoint);
  }
});
