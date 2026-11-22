# Canonical first-party authentication in Skipo apps

The single canonical flow is:

Skipo app identity and protected workspace composition
→ Floks **LuthOidcGate** (inline email, registration, Google, loading)
→ Kloks **createApplicationAuthClient** (same-origin cookie-only client)
→ Kloks **createCanonicalApplicationOAuthBff** (PKCE, OAuth code, cookie and revocation)
→ Luth / Better Auth (issuer, credentials, consent and token validity).

## Required invariants

1. Generated UI mounts Floks `LuthOidcGate` and never implements an alternative
   registration/login screen or locally verified email/password credentials.
2. Only Kloks creates the first-party `HttpOnly`, `Secure`, `SameSite=Lax`
   session cookie. Browser JavaScript never stores or sees a bearer/refresh token.
3. `/api/auth/oidc/*` stays on the application origin and delegates to the
   shared Kloks BFF, including Google initiation, callback, session and logout.
4. Floks displays a loading state while session verification remains pending,
   preventing the temporary login flash observed in earlier consumer migrations.
5. Protected HTTP routes accept identity only from a verified application cookie.
   Explicit machine callers can supply a genuine Luth OAuth bearer validated
   by UserInfo; a caller-controlled user ID, API key, or workspace selector
   never establishes authentication.
6. Only Luth/Better Auth owns credentials, account creation and issuer-side sessions.
   No local password hashes, JWT issuance, shadow authentication tables or
   alternate trusted-origin registration catalogue.
7. Guest UI is separate from authenticated API authorization and has no privileged
   access to verified workspaces.
8. Workspace records come from a service/data source; no placeholder workspace
   can be treated as persistent success.
9. Public package baseline: GutTS **2.2.6**, Kloks **3.0.12**, Floks **2.0.17**.
10. Real tests must cover cross-origin requests, callback and session protection,
   Google initiation, inline account creation, workspace gating, and sign-out.

Protocol logic must be runtime portable across Node, Cloudflare Workers, Vercel
and desktop hosts; platform-specific details remain thin adapters.
