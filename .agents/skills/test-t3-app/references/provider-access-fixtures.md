# Provider access fixtures

Load this reference only when a check needs a provider whose account access was refused, such as the Submit Appeal notice in the model picker.

## Antigravity access refused

The server restores a refusal on start only when the cached status names an account and the instance's own profile signs in as that same account. Stop the server first; it rewrites the cache on start.

1. Start the server once with an Antigravity instance so `<base-dir>/caches/antigravity.json` exists.
2. In `<base-dir>/userdata/settings.json`, give the instance `"usageAccess": "allowed"`. The account is only read with usage access.
3. In `<base-dir>/caches/antigravity.json`, set `accessRecovery` to `{"label": "Submit Appeal", "url": "https://antigravity.google.com/appeal", "deniedAt": "<ISO time>"}`, `message` to the refusal text, `status` to `"error"`, `availability` to `"unavailable"` and `auth.email` to any address.
4. Write `<base-dir>/userdata/providers/antigravity/<sha256 of the instance id>/antigravity-acp/antigravity-oauth-token` containing `{"auth_method": "consumer", "id_token_email": "<the same address>"}`.
5. Start the server. The picker shows the access as refused.

To hold the access recheck pending, point the instance's `config.binaryPath` at a script that never answers. Each recheck then ends at the probe timeout (about 2 minutes) and the access reads as unknown.
