# Sign in with Workeasy360

Keel is the Workeasy360 product **WorkEasyCRM** (product code `easy_crm`). People sign in to it with
their Workeasy360 account; Workeasy360 is the identity provider ([ADR-0013](adr/ADR-0013-workeasy360-identity-provider.md)).
With `WORKEASY360_SSO_ONLY` on (the default outside local development) it is the **only** way in.

## How it works

```
Workeasy360 app launcher ── https://crm.workeasy360.com/?organization=<uuid>
        │  frontend middleware (src/lib/launcher.ts)
        ▼
GET /api/auth/workeasy360/start?organization=<uuid>&next=<path>
        │  state, nonce, PKCE verifier, organization, next  -> single-use server-side flow, bound to this browser by a cookie
        ▼  302
Workeasy360 /authorize  (sign-in, MFA, organization choice, entitlement and seat checks)
        │  302
        ▼
GET /api/auth/callback/workeasy360?code=…&state=…
        │  state matched (constant time) and spent; code exchanged with a private_key_jwt
        │  client assertion; ID token verified offline (7 steps); claims -> user/org/membership
        │  django_login + allauth authentication record + user_logged_in signal
        ▼  302
next (default "/")          — or /login?sso_error=<code> on any failure
```

* Protocol: OpenID Connect authorization code + PKCE (S256), `private_key_jwt` client authentication,
  no refresh tokens. Only the issuer is configured; endpoints come from
  `{issuer}/.well-known/openid-configuration`, whose `issuer` must equal ours exactly. Discovery and
  the key set are cached for an hour; an unknown `kid` refreshes the key set once, then fails.
* ID token checks (the workeasy360-sso connector, `workeasy360_sso.tokens`): key by `kid` from the cached key set,
  algorithm from the key (RS256/ES256, never from the header), `aud` = client id, `iss`, `exp`/`nbf`
  with 30 s leeway, `typ == "id_token"`, `nonce` matches the session, `organization_id` present. `azp`,
  when present, must be the client id, and an `aud` that is a list must be exactly `[client id]` or come with
  `azp` = client id (a token minted for another client that merely lists us is refused). Then `product_code`
  must be present and equal `easy_crm` (a token that says nothing about its product is refused like a wrong
  one: `wrong_product`), and when the launcher named an organization the token must be for that organization.
  The callback signs in with Django's `login()`, which rotates the session key (or flushes another person's
  session), so a session id planted in the browser beforehand is worthless afterwards (tested).
* Keel's session is the product session after that: Workeasy360 is not called per request.

### Who signs in (`apps/accounts/workeasy360/provisioning.py`)

| Situation | Result |
|---|---|
| (issuer, `sub`) already linked | that Keel user (email changes at Workeasy360 do not matter) |
| a Keel account has the address, no Workeasy360 identity yet | refused: `account_conflict` ("contact your administrator"); **never merged by email**. An operator links it with `link_workeasy360_user` (see *Existing accounts*). Only with `WORKEASY360_LINK_BY_VERIFIED_EMAIL` on is it linked at sign-in, under the rules there |
| the address exists but Workeasy360 has not verified it | refused: `email_unverified` (no takeover) |
| the Keel account is linked to a different Workeasy360 account | refused: `account_conflict` |
| unknown address, verified | new account: no usable password, verified `EmailAddress`, name from `name` |
| unknown address, unverified | refused: `email_unverified` (an unverified address must not squat an account) |
| no `email` claim | refused: `email_missing` |

### Which organization

The Keel organization whose `workeasy360_organization_id` equals the token's `organization_id`. If
none exists, the sign-in creates it through `services.create_organization` (so the default pipeline
and `OrganizationCreated` subscribers run; the per-user owned-organization cap does not apply) and
that person becomes its **owner**. `organization_name` is only its starting name. Two simultaneous
first sign-ins collide on the unique column; the loser joins the winner's organization.

A suspended or deleting Keel organization is refused (`organization_unavailable`).

### Which membership

* active -> used as is (role unchanged);
* suspended or removed by a Keel admin -> refused (`membership_inactive`); signing in through
  Workeasy360 never undoes a Keel admin's decision;
* none -> created with the role Workeasy360's **default product-role policy** names (the ID token's
  `product_role`, see *Default product role* below), else `WORKEASY360_DEFAULT_ROLE` (default `sales_rep`),
  subject to the Keel plan's seat limit (`seat_limit`).

The session lands in that membership's organization (`active_membership_id`). Audit events:
`auth.sso_account_created`, `auth.sso_identity_linked`, `org.created` (source `workeasy360`),
`members.joined` (source `workeasy360`), `auth.login` (metadata `method: workeasy360`, `aal`), and
`auth.login_failed` (metadata `reason`) on every refusal.

### MFA

Workeasy360's `aal` claim (1 or 2) is stored in the session (`workeasy360_aal`). For a Workeasy360
session an organization's **Require MFA** setting is satisfied only by `aal >= 2`; a Keel
authenticator does not count, because Keel did not perform that sign-in. Password sessions keep the
existing rule (an enrolled authenticator). An `aal 1` user of such an organization sees a banner
asking them to turn on two-step verification in Workeasy360 and sign in again.

### Re-authentication

Sensitive actions call `require_recent_auth`. For a Workeasy360 session the newest authentication
record (a Workeasy360 sign-in, or a Keel MFA re-authentication) must be younger than
`ACCOUNT_REAUTHENTICATION_TIMEOUT` (10 minutes). allauth would otherwise treat a password-less account
as always recently authenticated. The "Confirm it's you" dialog offers **Confirm with Workeasy360**,
which runs the sign-in again and returns to the same page; the user then repeats the action.

Known gap: allauth's own MFA management endpoints (add/remove TOTP, passkeys) still use allauth's rule,
under which a password-less account without authenticators counts as recently authenticated.

### `WORKEASY360_SSO_ONLY`

When on:

* allauth password sign-in and password re-authentication are refused before the password is checked
  (`password_login_disabled`), sign-up answers 403, any other allauth sign-in (passkey) is refused in
  `pre_login`, and password-reset requests send nothing (to known or unknown addresses);
* `POST /api/v1/invitations/register/` (invitation sign-up with a password) answers 403
  `password_sign_in_disabled` — invitees sign in with Workeasy360 instead;
* `POST /api/v1/organizations/` answers 403 `organizations_managed_externally`;
* no personal workspace is created on login or email verification;
* the frontend hides the password form, sign-up and forgot-password (those pages redirect to `/login`)
  and the password card in Settings -> Security.

`GET /api/v1/auth/methods/` (public) returns `{"password": bool, "workeasy360": bool}`.

The development auto-login middleware is unchanged (it is not an allauth sign-in).

### Error codes (`/login?sso_error=`)

`cancelled`, `expired`, `unavailable`, `refused`, `rate_limited`, `not_entitled`, `no_seat`,
`provider_membership_inactive`, `organization_inactive`, `access_policy`, `email_missing`,
`email_unverified`, `account_conflict`, `account_disabled`, `membership_inactive`,
`organization_unavailable`, `seat_limit`, `wrong_product`. Nothing else is ever put in the URL;
details are logged (`workeasy360.sign_in_failed`). Workeasy360 authorize errors map as:
`access_denied` -> `cancelled`; `login_required`, `organization_required` -> `expired`;
`product_not_entitled` -> `not_entitled`; `product_no_seat` -> `no_seat`; `membership_inactive` ->
`provider_membership_inactive` (the Workeasy360 membership, distinct from Keel's
`membership_inactive`); `organization_inactive` -> `organization_inactive`; `access_policy_denied` ->
`access_policy`; `integration_suspended`, `invalid_scope`, `server_error`, `temporarily_unavailable`
-> `unavailable`; anything else -> `refused`.

## Settings

| Setting | Default | |
|---|---|---|
| `WORKEASY360_ISSUER` | — | Production: `https://accounts.workeasy360.com` (WorkEasy360 Accounts). Never `app.`: it serves no discovery document, and every sign-in would end in `sso_error=unavailable`. https is required in production; see *Moving to WorkEasy360 Accounts* |
| `WORKEASY360_CLIENT_ID` | — | from the Workeasy360 integration |
| `WORKEASY360_REDIRECT_URI` | — | `https://crm.workeasy360.com/api/auth/callback/workeasy360` (exact match) |
| `WORKEASY360_KEY_ID` | — | the credential id Workeasy360 returned for our public key |
| `WORKEASY360_PRIVATE_KEY` / `WORKEASY360_PRIVATE_KEY_FILE` | — | PEM (RSA or EC P-256), from the secret store; inline `\n` escapes allowed |
| `WORKEASY360_SCOPES` | `openid email profile organization` | |
| `WORKEASY360_PRODUCT_CODE` | `easy_crm` | ID tokens for another product, or without a `product_code`, are refused. It must not be empty or blank where sign-in is configured (an empty value would switch the check off): production refuses to start, `manage.py check` fails (`workeasy360.E001`), and if it happens anyway every sign-in is refused (`unavailable`). Leave it unset for the default |
| `WORKEASY360_DEFAULT_ROLE` | `sales_rep` | role for people joining an existing organization; never `owner` |
| `WORKEASY360_LINK_BY_VERIFIED_EMAIL` | `false` | `false`: a sign-in whose address belongs to an existing Keel account is refused (`account_conflict`) and an operator links it. `true`: the sign-in links it itself, only within the organization (see *Existing accounts*) |
| `WORKEASY360_SSO_ONLY` | `true` (`false` in dev and test) | |
| `WORKEASY360_POST_LOGOUT_REDIRECT_URI` | — | enables "sign out of WorkEasyCRM and Workeasy360"; https in production |
| `WORKEASY360_BACKCHANNEL_LOGOUT` | `true` | serves `POST /api/auth/workeasy360/backchannel-logout` (see below) |
| `WORKEASY360_ALLOW_INSECURE_HTTP` | `false` | local development only: http issuer/redirect URI on a loopback host; production refuses to start with it |
| `WORKEASY360_LAUNCH_URL` | the redirect URI's origin + `/` | published in `/.well-known/workeasy360-sso` as the launch URL; same origin as the redirect URI |
| `WORKEASY360_COMPATIBILITY_DOCUMENT` | `true` | serves `/.well-known/workeasy360-sso` for automatic sign-in setup (see below) |

Sign-in is offered when issuer, client id, redirect URI, key id and a private key are all set.
`config.settings.prod` refuses to start when `WORKEASY360_SSO_ONLY` is on and sign-in is not
configured (nobody could sign in), when the issuer or redirect URI is not https, when the key file
does not exist, or when sign-in is configured and `WORKEASY360_PRODUCT_CODE` is empty or blank.

## Registering WorkEasyCRM in Workeasy360

1. Generate a key pair (keep the private key out of the repository; gitleaks will block it):

   ```sh
   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out easy-crm-w360.key
   openssl pkey -in easy-crm-w360.key -pubout -out easy-crm-w360.pub
   ```

   (or EC P-256: `openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out easy-crm-w360.key`).
2. In Workeasy360, on the WorkEasyCRM integration (product `easy_crm`): token endpoint authentication
   `private_key_jwt`; redirect URI `https://crm.workeasy360.com/api/auth/callback/workeasy360`; launch URL
   `https://crm.workeasy360.com/`; scopes **`openid email profile organization`** (all four must be
   registered, or Workeasy360 answers `invalid_scope`). Upload `easy-crm-w360.pub`.
3. Register the back-channel logout URI `https://crm.workeasy360.com/api/auth/workeasy360/backchannel-logout`
   (same origin as the redirect URI; `python manage.py w360sso_manifest` prints both from the running
   configuration).
4. Set `WORKEASY360_KEY_ID` to the credential id Workeasy360 returns for that key, and
   `WORKEASY360_CLIENT_ID` to the client id. Put the private key in the secret store and expose it as
   `WORKEASY360_PRIVATE_KEY` or a mounted `WORKEASY360_PRIVATE_KEY_FILE`.
5. Rotation: register a second public key, switch `WORKEASY360_KEY_ID`/the private key, then retire
   the old credential in Workeasy360. `python manage.py w360sso_check` proves discovery, the key set and the
   credential against the live provider.

Local development: Workeasy360 accepts `http://localhost:*` redirect URIs outside production, e.g.
`http://localhost:4000/api/auth/callback/workeasy360` (the Next.js dev server proxies `/api/` to
Django). Register that URI on a development integration and set `WORKEASY360_ISSUER` to the local
Workeasy360 backend.

## The workeasy360-sso connector and back-channel logout (2026-11-16)

The OpenID Connect protocol is the shared **workeasy360-sso** connector (installed from its private repository,
see [Installing the connector](#installing-the-connector-private-repository); `INSTALLED_APPS` entry
`workeasy360_sso`), not Keel code: discovery and the key set, the authorization code
flow with PKCE, the single-use server-side flow bound to the browser by a cookie (several tabs can sign in at
once), `private_key_jwt`, ID-token and logout-token verification, the entitlement API with its cache and
rules, and the back-channel logout receiver. It reads its configuration from the `WORKEASY360_*` settings
above (`apps/accounts/workeasy360/connector_settings.py`); no environment or SSM name changed.

Keel keeps its rules around it: the three routes and their behaviour (`apps/accounts/workeasy360/views.py`,
the `sso_error` vocabulary the frontend maps), who signs in and where they land (`provisioning.py`, the
connector's user and organization adapters - one transaction), what is recorded about a sign-in (allauth's
backend and authentication record, `workeasy360_aal`/`workeasy360_sub`, `user_logged_in`), MFA and
"Confirm it's you", DRF enforcement of entitlement and its 403 codes (`entitlement.py`), background-job
gating (`background.py`).

**Data.** `ExternalIdentity` stays the authoritative (issuer, `sub`) → user link. The connector keeps a mirror,
`workeasy360_sso_federated_identity`, which migration `accounts.0007` back-filled and every sign-in keeps in
step; its session records (`workeasy360_sso_product_session`) say which Keel sessions a sign-in opened.
Other connector tables hold in-flight sign-ins and spent logout-token ids; `accounts.workeasy360_cleanup`
(Celery beat, every 6 h) purges what is no longer needed.

**Back-channel logout** (OpenID Connect Back-Channel Logout 1.0). Workeasy360 POSTs a signed logout token to
`/api/auth/workeasy360/backchannel-logout` (under `/api/`, the only prefix the edge routes to Django). The
connector verifies it (signature from the key set, `iss`, `aud`, `iat`/`exp`, the back-channel event, no
`nonce`, `typ: logout+jwt`) and accepts each `jti` once; a replay or a forged token is answered `400` and ends
nothing.

| Token names | Ends |
|---|---|
| `sid` ("sign out of this device") | the Keel sessions that Workeasy360 sign-in opened - nothing else; the same person's other devices stay signed in |
| only `sub` ("sign out everywhere") | every Keel session of that person: the connector's records, and `services.revoke_user_sessions` (session salt rotated, allauth sessions purged), which also ends sessions opened before this release |

A session opened before this release has no connector record, so only "sign out everywhere" reaches it. If
ending the sessions fails, nothing is recorded and Workeasy360 is answered `503` and delivers again. Both
cases are audited (`auth.logout` / `auth.sessions_revoked`, method `workeasy360_backchannel`).

Sign-out of WorkEasyCRM only is unchanged (allauth's session `DELETE`); it also ends the session's connector
record. A password sign-in in hybrid mode drops the federated keys and that record as well.

### Installing the connector (private repository)

The connector's repository, `WorkEasy360/workeasy360-sso`, is **private**, and nothing is published to an index.
This repository is public, so it does not carry the connector. `backend/pyproject.toml` (`[tool.uv.sources]`)
installs it from a git source over SSH, pinned to the full commit SHA of 0.4.0:
`e6a0381d0220ddcc09de9a11eaf26694e43a8bb0`, the merge of the connector's pull request #2 on its `main` branch
(0.3.1, `a98552f8f37e1e4f1fab1de99cc5b915cb9ed5c1`, until 2026-11-28). `uv.lock` records the same commit, so no
moved tag or branch changes anything. Installing needs read access to that repository.
Without it, `uv sync` stops at the connector.

**Developers.** Your GitHub account needs read access to `WorkEasy360/workeasy360-sso`. Then either:

- *SSH:* keep an SSH key for that account in your ssh-agent (`ssh -T git@github.com` greets you by name), and
  run `cd backend && uv sync` as before.
- *HTTPS through the GitHub CLI:* let git fetch this one repository over HTTPS, with `gh` as the credential helper:

  ```bash
  gh auth login && gh auth setup-git
  git config --global url."https://github.com/WorkEasy360/workeasy360-sso.git".insteadOf \
    "ssh://git@github.com/WorkEasy360/workeasy360-sso.git"
  ```

  The lock still names the SSH URL and the same commit; only your git changes how it fetches.
- *Docker:* either pass a token as the BuildKit secret, for example your GitHub CLI's:

  ```bash
  GH_TOKEN="$(gh auth token)" docker build --secret id=workeasy360_sso_token,env=GH_TOKEN backend
  ```

  or forward an ssh-agent holding a key with access: `docker build --ssh default backend`, or
  `docker compose build` (`ssh: [default]` in `docker-compose.yml`). On Windows the agent is the OpenSSH
  Authentication Agent service. The HTTPS rewrite in your own git configuration does not reach inside the build.
  With neither, the build stops at the connector step and says so.

**CI** (`ci.yml`, `deploy.yml`). Every job that installs backend dependencies or builds the backend image
(backend tests, lint and types, security, container build, deploy images) first runs
`.github/actions/workeasy360-sso-access`. That step:

- checks that the repository variable `WORKEASY360_SSO_APP_ID` and the secret `WORKEASY360_SSO_APP_PRIVATE_KEY`
  exist, and fails with a message naming whichever is missing;
- mints an installation token of the GitHub App **WorkEasy360 connector reader** with
  `actions/create-github-app-token` (pinned by commit, v2.2.2): `owner: WorkEasy360`,
  `repositories: workeasy360-sso`, `permission-contents: read`. The token lasts one hour, can read that one
  repository and nothing else, is masked in every log, and is revoked when the job ends;
- checks with `git ls-remote` that the token can read the repository.

The token is an output of that step, handed only to the step that needs it:

- `uv sync`: git's environment configuration on that one step, which fetches the locked SSH URL over HTTPS with
  the token. No file is written and no global git configuration is changed:

  ```yaml
  env:
    GIT_CONFIG_COUNT: "1"
    GIT_CONFIG_KEY_0: url.https://x-access-token:${{ steps.connector.outputs.token }}@github.com/WorkEasy360/workeasy360-sso.git.insteadOf
    GIT_CONFIG_VALUE_0: ssh://git@github.com/WorkEasy360/workeasy360-sso.git
  ```

  Later `uv run` steps reuse what that step installed and need no access.
- the image build: a BuildKit secret, `secret-envs: workeasy360_sso_token=WORKEASY360_SSO_TOKEN` (read from the
  step's environment, so it is not written to a file either).

The dependency spec stays the SSH URL, so developers keep using their own access. Pull requests from forks get no
secrets, so their backend jobs stop at the access step. Two caches are switched off because each would hold the
connector, and a cache saved on `main` can be restored by any pull request, forks included:

- setup-uv's cache, in the backend jobs. `uv cache prune --ci` keeps wheels built from source.
- the `type=gha` layer cache, for the deploy's API image.

**Image** (`backend/Dockerfile`). The builder stage installs git and the SSH client and pins github.com's host keys.
The dependency `uv sync` is one `RUN` with two optional mounts, and uses the first that is present:

1. the BuildKit secret `workeasy360_sso_token`: git fetches over HTTPS with it, set in that command's environment
   only (CI);
2. the caller's ssh-agent, `--mount=type=ssh` (a developer's `docker build --ssh default` or `docker compose build`).

With neither, the build stops at that step and says how to pass one. Both mounts exist for that step alone, and
git's clone stays in the uv cache mount, which is not part of the image. So no layer holds a token, a key or a
`.git` directory. The runtime stage copies only `/app`, which holds the installed package and its `direct_url.json`
(the SSH URL and the commit, no credential); it has neither git nor ssh. Checked on 2026-11-18 with a build that
received a token as the secret: the token appears in no layer, no image config or history, and no layer holds a
`.git` directory or a private key.

**The image is private because of where it is pushed.** The API image necessarily contains the connector's code,
so it must never reach a public registry. `deploy.yml` pushes it only to a private ECR repository, through the
deploy role (GitHub OIDC), and the EC2 host pulls it with its instance role (`deploy/ec2/terraform`;
`deploy/ec2/README.md`, "Private API image"). The web image holds no connector code and stays on the public GHCR
package `ghcr.io/workeasy360/ai-crm-web`. The public `ghcr.io/workeasy360/ai-crm-api` package only ever received
images built from `main` before the connector arrived (16 tags, checked 2026-11-18). Once the ECR deploy works,
make it private or delete it.

**Setting up the GitHub App** (repository owner, once). The App belongs to the `WorkEasy360` account, can read
repository contents only, and is installed on `workeasy360-sso` only.

1. Open <https://github.com/settings/apps/new> (Settings → Developer settings → GitHub Apps → New GitHub App).
2. **GitHub App name:** `WorkEasy360 connector reader`. Names are unique across GitHub, so add a suffix if it is
   taken. **Homepage URL:** `https://github.com/WorkEasy360`.
3. Leave **Callback URL** empty and **Request user authorization (OAuth) during installation** and **Enable Device
   Flow** unchecked. Under **Webhook**, uncheck **Active**.
4. **Permissions → Repository permissions → Contents: Read-only.** Metadata becomes Read-only by itself, which is
   required. Leave every other repository, organization and account permission at **No access**, and subscribe to
   no events.
5. **Where can this GitHub App be installed?** **Only on this account.** Then **Create GitHub App**.
6. On the App's **General** page, note the **App ID** (a number; it is not secret).
7. Under **Private keys**, click **Generate a private key**. The browser downloads a `.pem` file.
8. **Install App** (left menu) → **Install** next to `WorkEasy360` → **Only select repositories** →
   `WorkEasy360/workeasy360-sso` → **Install**.
9. Store both in this repository, then delete the key file:

   ```bash
   gh variable set WORKEASY360_SSO_APP_ID -R WorkEasy360/AI-CRM --body "<App ID>"
   gh secret set WORKEASY360_SSO_APP_PRIVATE_KEY -R WorkEasy360/AI-CRM < key.pem
   rm key.pem        # PowerShell: Remove-Item key.pem
   ```

10. Re-run the pull request's checks. The access step logs `WorkEasy360/workeasy360-sso is readable with a
    one-hour, read-only App token.`

The same App also serves EasyBook, whose CI installs the same connector (wired separately). Store the App ID and a
private key there the same way, under the names EasyBook's docs give. Generate a separate private key for each
repository: an App can have several keys, so each one can be deleted on its own.

To rotate the key, generate a new one, update the secret, then delete the old key on the App's page. To cut CI off
from the connector at once, delete the key, or uninstall the App from `workeasy360-sso`. Anyone who can push a
branch to this repository can write a workflow that uses the secret, as with any Actions secret. What the key can
ever do is mint tokens that read `workeasy360-sso`.

**The old deploy key.** The previous revision of this setup asked for a read-only deploy key
(`WORKEASY360_SSO_DEPLOY_KEY`). Nothing uses it any more. On 2026-11-18 `workeasy360-sso` had no deploy key, and
this repository had no such secret. If either was created since, remove both:

```bash
gh repo deploy-key list -R WorkEasy360/workeasy360-sso
gh repo deploy-key delete <id> -R WorkEasy360/workeasy360-sso
gh secret delete WORKEASY360_SSO_DEPLOY_KEY -R WorkEasy360/AI-CRM
```

**Upgrading.** Find the commit of the new release tag. Run
`gh api repos/WorkEasy360/workeasy360-sso/git/ref/tags/vX.Y.Z`; for an annotated tag (`"type": "tag"`), follow
up with `gh api repos/WorkEasy360/workeasy360-sso/git/tags/<sha> --jq .object.sha`. Put the commit in `rev` and
run `uv lock`. If the connector's `[build-system]` changed, update `build-constraint-dependencies` (the pinned
build backend). Then migrate, as for every connector release.

**Audit.** CI's `pip-audit --strict --require-hashes` checks every locked package except the connector
(`uv export --no-emit-package workeasy360-sso`). A VCS dependency carries no hash, and the connector is not on
PyPI to look up. Its dependencies (Django, PyJWT, httpx) remain in the export and are audited.

### Rolling out the connector release, and rolling it back

The platform side is Workeasy360 PR #4 (back-channel logout, ADR-069; drafted as ADR-067), stacked on its production branch. Keel
and the platform can be deployed in either order. Until both are live and the URI is registered, nothing is
sent to the receiver.

**Before deploying Keel**
1. Run `manage.py check --deploy` and `manage.py w360sso_check` with the production environment. The
   connector refuses some configuration the old client accepted, and in SSO-only production it refuses to
   start on any `workeasy360_sso.E001` error. Examples: a query string in `WORKEASY360_POST_LOGOUT_REDIRECT_URI`,
   a trailing `/` on `WORKEASY360_ISSUER`, an RSA key under 2048 bits. Fix those first.
2. Take a database snapshot, as for every release.
3. The connector App is set up (`WORKEASY360_SSO_APP_ID`, `WORKEASY360_SSO_APP_PRIVATE_KEY`), and the API
   image goes to the private ECR repository: `deploy/ec2/terraform` applied, `AWS_DEPLOY_ROLE_ARN` and
   `AWS_REGION` set ([Installing the connector](#installing-the-connector-private-repository);
   `deploy/ec2/README.md`, "Private API image"). A public API image publishes the private connector.

**Deploy**
1. `migrate`: `workeasy360_sso.0001`/`0002` create the connector's tables, and `accounts.0007` back-fills the
   identity mirror. It only adds rows; nothing existing is changed.
2. Deploy `api`, `worker` and `beat`. Sessions that are already open keep working, and nobody is signed out.
   A sign-in that is mid-flight at the moment of the deploy ends once in `sso_error=expired`.
3. Check: one Workeasy360 sign-in works. `manage.py w360sso_manifest` prints the URLs to register.

**Turn on back-channel logout.** Do this only after Keel and platform PR #4 are both live.
1. In Super Admin, under Products → Easy CRM → Authentication, set the back-channel logout URL to
   `https://crm.workeasy360.com/api/auth/workeasy360/backchannel-logout`. Its hostname is already proven
   (carried over).
2. Sign out of Workeasy360 on one device. That device's Keel session ends, and Super Admin shows the delivery
   as delivered.

**Roll back**
1. First clear the back-channel logout URL in Super Admin. The old image answers `404` to its POSTs, and the
   platform would record each one as a refused delivery.
2. Redeploy the previous image (`f5c9254`). There is no migration to reverse.
   - The connector's tables stay; the old code ignores them.
   - `ExternalIdentity` was authoritative throughout and written exactly as before, so every user link is intact.
   - Sessions opened by the new code use allauth's backend and the same session keys, so they survive.
3. To redeploy the new image later, migrate again (a no-op); the identity mirror catches up at each sign-in.
4. Never drop the connector's tables while either image may still run. The cleanup task keeps them small.

## Moving to WorkEasy360 Accounts (`accounts.workeasy360.com`), 2026-11-17

WorkEasy360's central sign-in is moving from `https://auth.workeasy360.com` to
`https://accounts.workeasy360.com` (platform ADR-067). It is the same provider, with the same keys, the same
people (`sub`), and the same client id, credential, redirect URI and post-logout URI. Only the issuer changes.
The platform answers on both names while products move, and each name issues tokens only under its own `iss`.
Keel keeps verifying exactly one issuer, the configured one.

**Which value.** Use `https://accounts.workeasy360.com` once the platform is at stage b (its runbook,
`deploy/single-host/README.md`, "Accounts"). It is then served and issued on its own host. Before stage b,
discovery under that name is refused (fails closed), so do not switch earlier.

**Data, in the same release.** Keel links people on (issuer, `sub`) twice: `ExternalIdentity` and the
connector's mirror. Move both before the new configuration takes traffic:

```sh
python manage.py move_workeasy360_issuer --from https://auth.workeasy360.com           # dry run, both tables
python manage.py move_workeasy360_issuer --from https://auth.workeasy360.com --apply   # one transaction
```

- It moves the links to the configured issuer only, together with their open session records, and audits
  `auth.sso_issuer_moved`.
- It folds a duplicate link (the same person on the same Keel user under both names).
- If one person has two Keel users, or one Keel user holds two people, in either table, it moves nothing and
  lists them.
- Running it again moves nothing.

On 2026-11-16 production Keel was not completing any sign-in (`sso_error=unavailable`; SSM
`/keel/production/WORKEASY360_ISSUER` probably holds `app.`), so the dry run is expected to report
`identities=0`. Run it anyway: it is the evidence.

**Rollout**
1. Read SSM `/keel/production/WORKEASY360_ISSUER` (owner).
2. When the platform is at stage b, set it to `https://accounts.workeasy360.com`.
3. Deploy, running `migrate` and then `move_workeasy360_issuer --from <old value> --apply` before traffic. If
   the old value was `app.` (no sign-in ever completed), run the dry run only.
4. Check with `w360sso_check`, then one sign-in and one sign-out.

**Rollback** (while the platform is still at stage b or c): put the previous value back, then run
`move_workeasy360_issuer --from https://accounts.workeasy360.com --apply`.

Back-channel logout keeps working through the move: the platform signs each logout token with the issuer Keel
last redeemed a code under (platform ADR-069 addendum).

## Moving an existing customer to Workeasy360 sign-in

Before the first sign-in, attach their Keel organization to their Workeasy360 organization, or a new
empty one is created:

```sh
python manage.py link_workeasy360_organization <keel-org-id-or-slug> <workeasy360-org-uuid>
```

It refuses when either side is already linked and writes `org.workeasy360_linked` to the audit log.
Existing members keep their roles and data once each is linked to their Workeasy360 account (below); until
then their Workeasy360 sign-in is refused with `account_conflict`.

### Existing accounts: linking a person (`link_workeasy360_user`)

The same email address is not proof of the same person, so a Workeasy360 sign-in never takes over an existing
Keel account by its address. An operator who has confirmed who the person is links the two, for one
organization:

```sh
python manage.py link_workeasy360_user --email ada@example.com --subject <workeasy360-sub>     --organization <workeasy360-org-uuid> --actor "Priya (support)" --reason "ticket 4711"     # dry run
python manage.py link_workeasy360_user ... --apply                                           # link
```

* `--subject` is the person's Workeasy360 user id (`sub`); `--user-id` may replace `--email`. The link is made
  at the configured `WORKEASY360_ISSUER`.
* `--organization` must already be linked to a Keel organization (`link_workeasy360_organization`), and the
  account must be an active member of it. The dry run lists every other organization the link opens.
* Refused when the account already has a Workeasy360 identity, or the Workeasy360 identity already belongs to
  another account. Nothing is merged or moved.
* Audited as `auth.sso_identity_linked` (actor type `system`, in the organization): `link: operator`, `actor`,
  `reason`, `user_id`, `issuer`, `subject`, the organization ids, the other organizations, whether Keel had
  verified the address, and `password_kept`. The connector's identity mirror is written with it.

**Automatic linking (`WORKEASY360_LINK_BY_VERIFIED_EMAIL=true`, off by default).** The sign-in links the
account itself only when all of these hold; otherwise it is refused with `account_conflict` and the log says
which rule:

1. Workeasy360 says the address is verified (`email_verified` true; otherwise `email_unverified`), and Keel
   verified it too (an unverified Keel address may have been pre-registered by someone else);
2. the token's organization is linked to a Keel organization and the account is an active member of it;
3. the account belongs to **no other** Keel organization, whatever the status (a link would open them all, and
   Keel-only organizations are never checked with Workeasy360): never across organizations;
4. the account has no Workeasy360 identity yet (never re-linked), is active, and is not a staff account.

Every automatic link is audited as `auth.sso_identity_linked` with `link: automatic`, by the person signing in.

**Passwords are left as they are** on both paths (no authentication data is removed before migration and
linking are proven). A linked account that had a password can still use it while password sign-in is on.
`WORKEASY360_SSO_ONLY=true` (the production default) retires every password: password sign-in and password
re-authentication are refused before the password is checked, and no reset link is sent (see
*`WORKEASY360_SSO_ONLY`*). Removing the stored hashes afterwards is a separate, later step.

## Universal sign-in: what the person controls (2026-10-12)

Workeasy360 now lets each person choose how it signs them in to products (Workeasy360 ADR-044):
automatically, after asking ("Ask me each time", the default), or by preferring the product's own sign-in.
Nothing about that choice lives in Keel; what it means here:

* **The sign-in page** asks "Already a Workeasy360 user?" with **Access WorkEasyCRM**. When password sign-in
  is also on, Keel's own form sits on the same page, above it. The sign-in page itself **never
  starts a Workeasy360 sign-in by itself**, whatever its query (including `?sso_error=` after a refusal); only
  a visit to a page that needs a signed-in person does, and only when Workeasy360 is the only sign-in (see
  "Opening WorkEasyCRM directly" below).
* **Workeasy360's access chooser.** When the person's preference is to be asked, Workeasy360 shows its
  own "How would you like to access WorkEasyCRM?" page before returning a code. Keel sees nothing new: either
  the usual callback with a code, the product's own sign-in page (if registered and chosen), or
  `error=access_denied` when the person chose Cancel (shown as `cancelled`).
* **Error codes added on the Workeasy360 side:** `unauthorized_client` (WorkEasyCRM is registered there as
  not using Workeasy360 sign-in) maps to `unavailable`; `interaction_required` (only an answer to
  `prompt=none`, which Keel never sends) maps to `expired`.
* **"Confirm it's you" is a real confirmation.** Before, a round trip on a still-open Workeasy360 session
  counted as re-authentication. Now `start?reauth=1` sends `prompt=login` for the current organization (so
  Workeasy360 shows no organization chooser), Workeasy360 asks for the password again, and the callback
  refuses an ID token whose `auth_time` is older than the request (`reauthentication_failed`) or whose
  `sub` is not the Workeasy360 account signed in here (`reauthentication_wrong_account`). Someone else's
  password confirms nothing about the person at the keyboard, and the session is left exactly as it was -
  no silent account switch in the middle of a confirmation. For any Workeasy360 session, "recently
  authenticated" is measured from `auth_time` - when the password was entered at Workeasy360 - not from
  when Keel received the token.
* **Access is re-checked after sign-in, per person** (`apps/accounts/workeasy360/entitlement.py`).
  Workeasy360 checks the trial or plan, the membership and the seat at sign-in; Keel's own session then lasts
  up to 14 days. So Keel asks Workeasy360's entitlement API, as the integration guide requires, whether each
  organization linked to Workeasy360 may still use WorkEasyCRM. A signed-in request asks for the organization
  **and the person** (`organization_id` + `subject`, the ID token `sub` the person signed in with, kept on the
  session at sign-in so a request costs no query; a session without it looks it up once). Workeasy360 then
  also denies with `membership_inactive` (account disabled or locked, membership suspended or removed) or
  `no_seat` (per-seat product, seat unassigned): a removed member stops working within the window instead of
  when the session ends, and the app says "Your access to WorkEasyCRM in this organization has ended. Ask an
  administrator in Workeasy360." A Keel-only account in a linked organization has no `sub` and is asked at
  organization level, as background work is - unless `WORKEASY360_SSO_ONLY` is on: Workeasy360 is then the
  only way in, an account without a Workeasy360 identity cannot be asked about, and its request is refused
  with `403 workeasy360_sign_in_required` (the app shows "Sign in with Workeasy360"; signing in links the
  account by verified e-mail, after which it is checked per person). That closes a session opened before
  SSO-only was switched on and a Keel-only account in a linked organization. The session endpoint and
  sign-out stay reachable; an API credential acts for the organization and is still asked at organization
  level; with SSO-only off (development, `sso_optional` browser checks) nothing changes. One cached answer per (organization, person) for
  `revalidate_after` (capped at 900 s, at least 30 s), a denial re-asked after 60 s, authenticated with Easy
  CRM's own `private_key_jwt` credential. Every tenant API request (`RequirePermissions`, after the MFA
  policy) is refused with `403 workeasy360_access_ended` once the answer is `deny`, and every write with
  `workeasy360_read_only` while `write_allowed` is false; API credentials included. The session and sign-out
  stay reachable, and the app shows one "WorkEasyCRM access has ended" screen (Try again, Sign out). A
  Workeasy360 outage is never a denial: the last answer stands, with none access continues, and after a
  failure the next attempt waits 60 s. A Keel-only organization is never checked. The worst case after
  access ends is one window (15 minutes).
  A refusal is not an outage: when Workeasy360 refuses WorkEasyCRM's own client (400/401/403 - a revoked
  credential, a suspended integration) access is refused too (`workeasy360_access_unverified`, "WorkEasyCRM can't
  confirm your access"), logged as an error, and **client-wide**: for 60 s after one, every question (a person's, an
  organization's, a job's) fails closed without being asked, and a 429 (Workeasy360 limits failed client
  authentications) within 5 minutes of the last refusal counts as a refusal, not an outage (the one question
  asked after the 60 s can still meet that limiter); after the 60 s one question is
  asked again. The mark survives a cache outage like a denial (each process keeps its own copy). A known denial never lapses into
  access: it is cached without expiry and each process keeps its own copy, so a Redis outage (production runs
  with `CACHE_FAIL_OPEN`) or an eviction cannot hand access back. Any unexpected failure counts as an outage,
  never a 500. Starting an export stays allowed while read-only (`entitlement_read_actions` on the export
  viewsets).
* **Background jobs ask too** (`apps/accounts/workeasy360/background.py`; classes below). A job with a
  customer business effect checks the organization (no person) through the same module - same cache,
  single-flight, back-off and refusal rules - before the effect. A denial is trusted for 900 s, not 60 s: an
  expired organization's jobs cost one question per window. It needs `allow` **and** `write_allowed`.
  Denied: the effect is skipped, `workeasy360.background_skipped` is logged (organization, task, reason),
  nothing is raised (so nothing retries in a loop) and nothing is deleted or rescheduled; the sweepers leave
  the denied organization's rows out of their batches (so they cannot starve the others) and pick them up
  after renewal. Outage: the last answer stands, with none the job runs. Only organizations linked to
  Workeasy360 are asked.

  | Class | Task | Effect and what a denial does |
  |---|---|---|
  | A | `activities.send_reminders` (beat, 60 s) | in-app reminders; stay unsent, go out after renewal |
  | A | `notifications.deal_health_sweep` (beat, daily) | stale-deal and risk alerts (AI risk scoring); skipped for the day |
  | A | `messaging.send_email_message`, `messaging.send_whatsapp_message` | outbound customer messages; not claimed, the message stays queued |
  | A | `messaging.resume_queued_sends` (beat, 300 s) | sweeper: sends still QUEUED after 5 minutes are handed to a worker again (denied organizations left out) |
  | A | `messaging.sync_email_accounts` (beat, 300 s) and `messaging.sync_email_account` | pulls mail into the CRM; not fanned out / not synced |
  | A | `integrations.dispatch_event`, `integrations.deliver` | outbound webhooks; events and deliveries stay pending |
  | A | `integrations.run_sync_job`, `integrations.schedule_sync` | external syncs; jobs stay as they are, connections stay due |
  | A | `integrations.process_inbound_event` | applies inbound webhooks to CRM data; stays received |
  | A | `integrations.drain` (beat, 30 s) | sweeper: rows of denied organizations are left out of every batch; also hands inbound events still RECEIVED after 5 minutes to a worker again |
  | A | `rag.index_source`, `rag.rebuild_organization` | AI embedding work; index events stay pending |
  | A | `rag.drain_pending` (beat, 120 s) | sweeper, as above |
  | A | `importexport.run_import` | changes customer data; a PENDING job is marked "Paused: ... continues once access is renewed" |
  | A | `importexport.resume_stalled_imports` (beat, 300 s) | sweeper, as above; also runs those paused jobs after renewal, claiming each by clearing its marker in one UPDATE |
  | A | `automation.run_rules` | automation actions (tasks, notifications, WhatsApp templates); the run is recorded PENDING and not acted on |
  | A | `automation.run_due` (beat, 300 s) | sweeper: acts on PENDING runs that are due (delayed steps, runs held while access had ended); denied organizations left out |
  | B | `importexport.run_export` | finishing an export the customer already asked for; allowed while read-only too |
  | B | `importexport.purge_expired`, `importexport.fail_stale_jobs` (beat) | expiry and quota cleanup; `fail_stale_jobs` leaves a denied organization's imports alone (they are waiting, not lost) |
  | B | `messaging.reconcile_stuck_sends` (beat) | settles sends already in flight; never a second message |
  | B | `rag.purge_organization` | deletion and erasure |
  | C | `accounts.send_email` | transactional mail (sign-in, invitations, security); no organization context |
  | C | `observability.publish_celery_metrics`, `observability.publish_dependency_health` (beat) | system monitoring |

  Skipped work resumes after renewal, once. Three kinds of work are parked when a job skips: a queued
  message, a received inbound webhook (the webhook endpoint cannot refuse it: it is not a person), a paused
  import. `messaging.resume_queued_sends` and `integrations.drain` hand QUEUED messages and RECEIVED
  inbound events older than 5 minutes to a worker again (5 minutes: well past normal queueing, so a send
  merely waiting behind others is rarely handed over twice; and if it is, the claim - QUEUED to SENDING, or
  RECEIVED under a `skip_locked` row lock - lets exactly one run apply it). Sends that reconciliation puts
  back to QUEUED are caught the same way.

  Two timing rules apply to every entitlement question: the HTTP call has a 5 s timeout (sign-in keeps
  10 s), since a request makes it inside its database transaction; and Celery's `SoftTimeLimitExceeded` is
  never swallowed as an outage.
* **"Confirm it's you" needs a Workeasy360 account to confirm.** For a Keel-only account (or nobody signed
  in) `start?reauth=1` is refused (`reauthentication_failed`), so an unbound confirmation can never sign in
  whoever answers. A Workeasy360 authentication record without `auth_time` does not count as recent.
* **No local password for a Workeasy360 account**, even with password sign-in on: setting, changing or
  resetting one is refused (`password_managed_by_workeasy360`) and no reset link is sent. A local password
  would be a second way in that skips Workeasy360's MFA, access policy and membership checks.
* **Sign-out.** "Sign out of WorkEasyCRM" ends Keel's session only. With
  `WORKEASY360_POST_LOGOUT_REDIRECT_URI` set (and registered in Workeasy360 as a post-logout URI of the
  WorkEasyCRM integration), the account menu also offers **Sign out of WorkEasyCRM and Workeasy360**: Keel's
  session ends first, then `GET /api/auth/workeasy360/logout` sends the browser to Workeasy360's
  `end_session_endpoint`, which asks the person to confirm and returns them to that URI. Other products'
  sessions are not ended - no product implements a logout contract Workeasy360 could call. Both sign-outs
  leave the signed-out marker (below), so neither is followed by an automatic sign-in.
* **Account switching.** A callback for a different person than the one signed in flushes the session
  (`django_login`), so nothing of the first person's session survives.

| Setting | Default | |
|---|---|---|
| `WORKEASY360_POST_LOGOUT_REDIRECT_URI` | — | e.g. `https://crm.workeasy360.com/login`; https in production; exact match with Workeasy360's registration. Empty: only Keel's own sign-out |

## Opening WorkEasyCRM directly (2026-10-12)

Workeasy360 integration guide 6b. A person who is already signed in to Workeasy360 and types WorkEasyCRM's
address arrives signed in: no WorkEasyCRM sign-in page and no password. Workeasy360 needs no change for this
(its authorization endpoint already reuses its own session and applies the person's preference).

**Start, don't ask.** When `WORKEASY360_SSO_ONLY` is on, a browser with no WorkEasyCRM session that navigates to
a page needing a signed-in person goes straight to `/api/auth/workeasy360/start?next=<that page>` (no
organization hint). It is the client-side `AuthGate` (`frontend/src/components/auth-gate.tsx`) that does it,
the one place every such page passes through: `GET /api/v1/session/` answers 401, the gate has learned from
`GET /api/v1/auth/methods/` that the server offers **no password and does offer Workeasy360**
(`password: false`, `workeasy360: true`), and it replaces the page with the start URL (`location.replace`,
so the page leaves the history like a server redirect). Meanwhile it shows only "Signing you in with
Workeasy360..." (one `h1`, no form). That wait has one persistent status region (`role="status"`, visually
hidden) whose text goes from "Loading" to "Signing you in with Workeasy360..." so screen readers announce it;
if the browser is still on that page after about 5 seconds the page offers **Continue with Workeasy360** (the
same start URL) and **Go to the sign-in page**, and if the browser restores the page from its back/forward
cache the gate decides again (through the loop guard, so normally the sign-in page). `next` is the current path and query through the same validation as
everywhere (`safe-next`: a same-site path or nothing; a hostile value is dropped, never forwarded). `/`
redirects to `/pipeline` first, so a direct visit to the root continues to `/pipeline`. What Workeasy360 does
next depends on the person: it completes silently when it has a session and the preference is Automatic (the
default), asks first when the preference is "Ask me each time", and shows its central sign-in when it has no
session. The launcher's `/?organization=<uuid>` entry is unchanged (the middleware still sends it to
`start` for that organization).

**Never by itself.** The sign-in page, with "Continue with Workeasy360" (**Access WorkEasyCRM**), is shown instead of
an automatic start when:

| Case | How it works |
|---|---|
| The sign-in page itself | It never starts anything, whatever its query, including `/login?sso_error=...` after a refusal. |
| The person signed out of WorkEasyCRM in this browser | The **signed-out marker**: a session cookie (no `Max-Age`, so every tab sees it and it ends with the browser session) with value `1`, `Path=/`, `SameSite=Lax`, readable by script because it carries no secret. It is named like the CSRF cookie: **`__Host-keel_signed_out`** over https (with `Secure`; the prefix means only this exact host can set it, so a sibling subdomain can neither plant nor shadow it) and **`keel_signed_out`** over http. The marker counts as set if ANY cookie of either name has the value `1` (`document.cookie` can list several; the first is not necessarily ours). `logout()` (`lib/api/allauth.ts`), which both "Sign out of WorkEasyCRM" and "Sign out of WorkEasyCRM and Workeasy360" (and the sign-out buttons of the gate's messages) call, sets it before the request. It stays set when the outcome is unclear (a network error, a 5xx: the session may already be gone) and is taken back only when the server clearly refused (a 4xx other than 401, such as a 403 for a failed CSRF check: the person is still signed in). A successful sign-in clears it under both names: the callback (`SIGNED_OUT_MARKER_COOKIES` in `apps/accounts/workeasy360/views.py`) answers with `Set-Cookie: <name>=; Max-Age=0; Path=/` for each (the `__Host-` one with `Secure`), and a successful password or second-factor sign-in clears it in the browser. While it is set the gate sends a visitor to `/login?next=...`. Starting a sign-in does not clear it; only a sign-in that succeeded does. |
| The loop guard | This browser tab already started automatically less than 60 seconds ago and still has no session (a dropped cookie, a failure not reported as `sso_error`). `sessionStorage["keel.sso.auto-start"]` holds the time of the last automatic start; within 60 s the gate shows the sign-in page instead. The first resolved session removes the entry (so a sign-in that worked, followed by a later revocation, starts again). If the browser blocks storage the start cannot be remembered, so none is made. |

**Everything else is unchanged.**

* A session that exists but whose access ended keeps its explanation ("WorkEasyCRM access has ended", "Sign in with
  Workeasy360"): automatic start is only for "no session at all", and nothing replaces a session silently.
* API calls are never redirected; they answer 401 as before. Only the gate (a page navigation) starts a sign-in.
* If the methods endpoint cannot be reached, or Workeasy360 sign-in is not configured here, the visitor gets the
  sign-in page (which falls back to the password form), never a start that cannot work.
* **Not SSO-only** (password sign-in is also on): unchanged. A visitor without a session goes to
  `/login?next=<page>`, which offers both ways in (the person may want either).

## Connector 0.4.0: automatic sign-in setup and the default product role (2026-11-28)

Platform ADR-074 (automatic sign-in setup) and ADR-078 (self-service activation, default product roles).

### `/.well-known/workeasy360-sso`

The connector's `*well_known()` route (`config/urls.py`) serves the compatibility document that Workeasy360's Super
Admin reads to register, verify and activate Easy CRM's sign-in without manual steps:
- the product code, client id and issuer;
- the callback, sign-out return, launch and back-channel logout addresses, built from
  `WORKEASY360_REDIRECT_URI`'s origin, never from the request's `Host`;
- the **public** half of the `private_key_jwt` key.

With `?challenge=<32-128 URL-safe characters>` it adds a 120-second proof signed with the private key
(`typ: w360-sso-setup+jwt`, `aud: <issuer>/sso-setup`), which can never serve as a client assertion. It is public,
`no-store`, and exempt from the SSO middleware.

**Edge.** Every edge routes exactly this one path to Django:
- `deploy/ec2/Caddyfile` (the `@django` matcher);
- `infra/nginx/default.conf` (`location =`, rate-limited);
- `infra/terraform/alb.tf` (listener rule `api`);
- `infra/terraform/cloudfront.tf` (`api_paths`: caching disabled, because each challenge is signed afresh).

Without these, the Next.js frontend would answer 404 and setup would stay *Pending Configuration*.

**Check after deploying:** `curl -s https://crm.workeasy360.com/.well-known/workeasy360-sso` shows
`"product_code": "easy_crm"` and one public key. Then use *Check now* on Super Admin's Integration tab.

### Default product role (`product_role`)

Under the `organization` scope, Workeasy360 now sends `product_role`: the role its per-product policy gives the
person (Super Admin, Product Manager, Availability, *Default product roles*). `provisioning.role_for_sign_in` maps it
for a person **joining** an organization:

| `product_role` | Keel role |
|---|---|
| `admin` | `admin` |
| `manager` | `sales_manager` |
| `member` | `sales_rep` |
| `viewer` | `viewer` |
| a Keel role key (`sales_rep`, `sales_manager`, ...) | that role |

Rules:
- **Owner is never granted by the claim.** The person whose sign-in created the organization is its owner, as before.
- **Absent, malformed or unknown means `WORKEASY360_DEFAULT_ROLE`.** The value must match
  `^[a-z][a-z0-9_]{1,31}$` and be in `ASSIGNABLE_BY_ADMIN`; anything else is never a refusal.
- **Only when the membership is created.** A later sign-in never changes the role, so a role a Keel admin changed
  stays. Re-applying the role at every sign-in is an open owner decision (platform `docs/auto-trial/product-roles.md`).
- **`organization_roles` is not read.** It grants nothing.
- **No staff flags.** No claim ever sets `is_staff` or `is_superuser`.

`members.joined` (source `workeasy360`) records `role_source` (`workeasy360_policy` or `default`) and the claim.
Tests: `tests/accounts/test_workeasy360_product_role_and_setup.py`.
