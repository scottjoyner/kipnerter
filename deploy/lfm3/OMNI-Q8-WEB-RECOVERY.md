# Private Omni Q8 web-only recovery

This candidate replaces the old web service's dependency on the retired X1 LFM3
process. It does not modify Tailscale Serve, Funnel, public ingress, OIDC,
model loading, admission, or any credential. The existing private listener
must remain loopback port 3357. The model catalog check is not generation proof.

Prerequisites: merged, fully qualified exact revision; independent authorization
for this private endpoint roster; verified clean checkout at
`~/git/kipnerter-omni-q8-release`; production Next.js build from that revision;
web-only admission PASS (root filesystem, memory, swap and I/O pressure); Deathstar idle and serving the reviewed Q8 alias. The generic heavy-job guard's 200 GiB secondary-SSD reserve is intentionally not applied to this 384 MiB web-only unit because its checkout, build output and runtime write only to the root filesystem. Do not relax the separate memory, swap, I/O or 64 GiB root reserve gates.

Prepare a separate mode-0600 environment file at
`~/.config/kipnerter/omni-q8-web.env` containing the exact merged SHA as
`KIPNERTER_RELEASE_SHA` and the JSON roster from the preflight's ROSTER constant
as `KIPNERTER_LFM3_ENDPOINTS`. Do not reuse or print browser credentials.

Install the separate reviewed service under the user systemd directory, retain
the previous unit/config untouched, and verify port 3357 has no competing owner.
The web app pins Next.js build workers to two. Run dependency installation and production build on root under a 6 GiB memory cap, zero swap, low CPU/I/O weights, and a 256-task limit, only when the web-only admission check passes. Start only the web-only unit after the same guard and exact-release preflight pass. Do not enable the old model
or old web service. Check exact /api/release revision, /chat HTTP 200, real
/api/chat/completions response with model LFM3 Omni 2B Q8 and a known synthetic
answer, and the private Tailnet HTTPS path. Verify the old model stays stopped.
If any check fails, stop the candidate and retain the earlier artifacts; do not
automatically restart a retired inference workload. Enable on boot only after
acceptance. Public ingress and dashboard identity remain separate release gates.
