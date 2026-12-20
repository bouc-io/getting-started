# Debugging a JWT end to end: browser cookie to backend

How to follow one cookie-only request from the browser to a backend, and confirm at each hop
that the identity is what it should be.

The browser holds only the oauth2-proxy session cookie (`__secure-boucio`). On every call to
`api.<domain>`, Istio asks oauth2-proxy (ext-authz) to check the session; oauth2-proxy answers
with the access token as `Authorization: Bearer`, and Istio puts it on the request before it
reaches the backend. The backend sidecar and the app then both verify it.

Examples use the local cluster (`pik8s.internal`); replace it with your `CLUSTER_DOMAIN`. The test
call is `GET /v1/admin/me`, because it answers with the claims the backend read from the token.

## 1. Browser: the session cookie

Sign in on `https://agent.pik8s.internal`, then open DevTools > Application > Cookies.

Check: exactly one `__secure-boucio`, `HttpOnly`, `Secure`, `SameSite=Lax`, domain
`.pik8s.internal`. Its value is a short ticket, not a JWT.

## 2. Console: the page cannot read the cookie

```js
document.cookie
```

Check: `''`.

## 3. Console: what the session says about you

```js
await (await fetch('/oauth2/userinfo')).json()
```

Check: `user`, `email`, `preferredUsername`, and `groups` holding your realm roles, no prefix.

## 4. Console: no token is handed to the page

```js
[...(await fetch('/oauth2/auth')).headers.keys()]
```

Check: neither `authorization` nor `x-auth-request-access-token` is listed.

## 5. Cluster: the session lives in Valkey

```bash
kubectl exec -n oauth2-proxy deploy/oauth2-proxy-rel-valkey -c valkey -- sh -c 'valkey-cli -a "$VALKEY_PROBE_PASSWORD" --no-auth-warning DBSIZE'
```

Check: 1 or more. Keys are named `__secure-boucio-<id>`, which is what the cookie ticket points at.

## 6. Console: make a cookie-only API call

```js
await (await fetch('https://api.pik8s.internal/v1/admin/me', {credentials: 'include'})).json()
```

Check: `user_id`, `name`, `email`, `org_id` come back, so the backend read your token's claims.
In the Network tab, the request has a `Cookie` header and no `Authorization` header.

## 7. Gateway: the request was let through

```bash
kubectl logs -n istio-system deploy/istio-ingressgateway --since=5m | grep '/v1/admin/me'
```

Check: `200 - via_upstream`. Note the request id (the UUID after the user agent).
A 401 here means ext-authz found no session; a 403 means a policy refused it.

## 8. oauth2-proxy: the ext-authz check passed

```bash
kubectl logs -n oauth2-proxy deploy/oauth2-proxy-rel -c oauth2-proxy --since=5m | grep '/v1/admin/me'
```

Check: one line with your email and `static://200`, carrying the same request id. That is the
check that answered with the injected `Authorization`. A caller sending its own bearer
(agent-cli, Postman) produces no line here: the check is skipped for it.

## 9. See the injected token itself

The gateway strips the token from `/oauth2` responses, so this step talks to the proxy directly.
Copy the `__secure-boucio` value from DevTools. It is a live credential: keep it in your terminal
and never paste it anywhere else.

In a second terminal:

```bash
kubectl port-forward -n oauth2-proxy deploy/oauth2-proxy-rel 4180:4180
```

Then:

```bash
TOKEN=$(curl -s -o /dev/null -D - -H "Cookie: __secure-boucio=<value>" http://localhost:4180/oauth2/auth | awk 'tolower($1)=="authorization:"{print $3}' | tr -d '\r')
```

```bash
python3 -c 'import sys,json,base64;p=sys.argv[1].split(".")[1];print(json.dumps(json.loads(base64.urlsafe_b64decode(p+"="*(-len(p)%4))),indent=1))' "$TOKEN"
```

Check:

- `iss` is `https://sso.pik8s.internal/realms/users`.
- `aud` contains `boucio-api`.
- `azp` is `oauth2-proxy`.
- `org_id` and `realm_access.roles` are present.
- `exp` is in the future.
- `sid` is your Keycloak session (step 13).

## 10. Backend sidecar: the mesh accepted the token

```bash
kubectl logs -n default deploy/admin-api-chart -c istio-proxy --since=5m | grep '/v1/admin/me'
```

Check: `200`. A `401 ... jwt_authn` means the token was invalid (issuer, audience or expiry);
a `403 RBAC: access denied` means no token arrived.

## 11. Backend app: the service verified it too

```bash
kubectl logs -n default deploy/admin-api-chart -c admin-api-chart --since=5m | grep -E 'verify_fail|Token verification'
```

Check: no output. Successes are not logged, only failures. Your requests appear as normal lines
carrying your `user_id`, `org_id` and a `trace_id`.

## 12. Jaeger: the same request as a trace

Open the Jaeger UI (NodePort 30686 on any node, for example `http://<node-ip>:30686`), service
`admin-api-server`, operation `GET /v1/admin/me`.

Check: the trace contains `middleware - authenticate`. For an agent run, the `run.execute` span
carries `enduser.id` and `org.id`, and the same token is relayed to memory-api, portal-api and the
distiller inside that one trace.

## 13. Keycloak: the session behind it

Admin console > realm `users` > Users > your user > Sessions; then Realm settings > Events.

Check: the session ID matches the token's `sid` and lists client `oauth2-proxy`. Events shows
`LOGIN` and `CODE_TO_TOKEN`, and later `REFRESH_TOKEN`.

## 14. Refresh, after 2 hours or more (`cookie_refresh`)

Repeat step 9.

Check: `iat` is newer, `sid` is unchanged, and the page kept working without a reload.

## 15. Sign out

Click Logout in a UI, then repeat steps 5 and 6.

Check: Valkey drops by one, and the step 6 call fails. The gateway answers 401 without CORS
headers, so the console shows a network error. Back on the UI host you get the Keycloak login
page, not a silent re-login.
