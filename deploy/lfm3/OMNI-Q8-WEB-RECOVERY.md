# Private Omni Q8 web-only recovery

This candidate replaces the old web service's dependency on the retired X1 LFM3
process. It does not modify Tailscale Serve, Funnel, public ingress, OIDC,
model loading, admission, or any credential. The existing private listener
must remain loopback port 3357. The model catalog check is not generation proof.

Prerequisites: merged, fully qualified exact revision; independent authorization
for this private endpoint roster; verified clean checkout at
`~/git/kipnerter-omni-q8-release`; production Next.js build from that revision;
existing resource guard PASS; Deathstar idle and serving the reviewed Q8 alias.
Do not build, start, or switch services while the existing resource guard is HOLD.

Prepare a separate mode-0600 environment file at
`~/.config/kipnerter/omni-q8-web.env` containing the exact merged SHA as
`KIPNERTER_RELEASE_SHA` and the JSON roster from the preflight's ROSTER constant
as `KIPNERTER_LFM3_ENDPOINTS`. Do not reuse or print browser credentials.

Install the separate reviewed service under the user systemd directory, retain
the previous unit/config untouched, and verify port 3357 has no competing owner.
Start only the web-only unit after the guard passes. Do not enable the old model
or old web service. Check exact /api/release revision, /chat HTTP 200, real
/api/chat/completions response with model LFM3 Omni 2B Q8 and a known synthetic
answer, and the private Tailnet HTTPS path. Verify the old model stays stopped.
If any check fails, stop the candidate and retain the earlier artifacts; do not
automatically restart a retired inference workload. Enable on boot only after
acceptance. Public ingress and dashboard identity remain separate release gates.
