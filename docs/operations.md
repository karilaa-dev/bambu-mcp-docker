# Bambu MCP operations

## Container configuration

The server listens on container port 8000 and accepts MCP requests at `/mcp`. Compose publishes the port on host loopback by default. If a client sends an `Origin` header, set `MCP_ALLOWED_ORIGIN` to the exact trusted origin.

Persist `/config` across upgrades. It holds Bambu cloud tokens, printer addresses, LAN access codes, the OAuth configuration and the app’s OAuth token database. The default container user is `99:100`. Grant it read access to files for `upload_file` and write access to the directory for `download_file`. Both tools resolve their local paths inside `/files`.

The default OAuth configuration path is `/config/oauth.json`; override it with `BAMBU_OAUTH_CONFIG`. Keep this credential file private and readable by the container user. Missing or invalid credentials prevent normal startup. For isolated local use, `BAMBU_ALLOW_UNAUTHENTICATED=true` explicitly enables the old unauthenticated mode when the default configuration is absent.

The app persists hashed access and refresh tokens in `/config/oauth-tokens.sqlite`. Access tokens last one hour. Each refresh replaces the token pair and renews the 30-day refresh window. To invalidate all grants, rotate the OAuth client secret and restart. To reset printer setup too, stop the container, clear its saved Bambu credentials in `/config/bambu` and remove any legacy printer credentials from the container environment.

The public HTTPS proxy must forward the discovery, authorization, sign-in and token endpoints along with `/mcp`. If replacing a separate OAuth gateway, switch the proxy upstream to the app and reconnect the client. Metadata advertises the configured public origin regardless of the internal Docker address. Use the exact callback from the client setup. [ChatGPT OAuth guidance](https://developers.openai.com/plugins/build/auth)

## Printer setup

- **OAuth onboarding** — Enter the printer serial, LAN IPv4 address and access code in the browser. Setup asks for the existing connector client secret when choosing a new printer on an unconfigured server. Legacy serial and onboarding IP settings prefill the form. Changing a configured serial also requires the connector secret. `BAMBU_PRINTER_MODEL` remains an optional model hint.
- **Cloud ownership** — The app checks the account’s bound devices. If Bambu blocks discovery, the app uses the signed-in account to request the configured printer’s firmware version over cloud MQTT. The printer must be online to answer. LAN verification uses the address entered on the setup page.
- **Existing console and LAN settings** — `bambu login`, `bambu lan SERIAL IPV4 MODEL` and the existing `BAMBU_LAN_IP` / `BAMBU_LAN_ACCESS_CODE` settings still support manual configuration.
- **File transfers** — The printer must allow LAN FTPS on TCP 990 and its passive data port. Transfers verify the printer serial against the bundled Bambu CA.
- **Camera** — Enable LAN Mode Liveview on the printer. Supported models use port 6000 or RTSPS on port 322.
- **Signing** — To use `sign_message`, supply your own PEM credentials through `BAMBU_APP_PRIVATE_KEY` and `BAMBU_APP_CERTIFICATE`.

## Diagnostics and testing

`GET /health` checks the HTTP service. `docker exec bambu-mcp bambu check` validates the printer configuration. Call `list_printers` and `get_status` to verify connectivity. An anonymous request to protected `/mcp` returns 401 with a Bearer challenge. Use a Streamable HTTP MCP client to call tools.

```sh
docker compose config --quiet
docker build -t bambu-mcp:local .
tests/run.sh
```

The offline tests exercise MCP, console login and printer operations in isolated containers.

## Build inputs, licensing, and provenance

| Input | Pin and packaging |
| --- | --- |
| Bambu MCP | Package 2.0.0, commit `958e3f00b37d2853ba145d5e112aa910b4aa3d28`. Upstream has no published Git tag or GitHub release at this revision. Built from a checksum-verified archive using its npm lockfile. [Pinned source](https://github.com/dylansantwani/bambu-cloud-mcp/tree/958e3f00b37d2853ba145d5e112aa910b4aa3d28) |
| RTSPS camera decoder | Official FFmpeg 7.1.6 source tarball with pinned SHA-256, compiled minimally (LGPL-2.1, GnuTLS, RTSP/RTSPS, H.264/HEVC/MJPEG) with no extra runtime apt packages. |
| Base image | Digest-pinned Node 22 Bookworm slim with production npm dependencies. |
| Local MQTT trust | The image verifies the printer certificate against the configured serial and the checksum-pinned public [Bambu Studio printer CA bundle](https://github.com/bambulab/BambuStudio/blob/0fb12db2029d38b100d9498c2af309c347a40946/resources/cert/printer.cer). Cloud MQTT uses its normal public trust roots. |

The packaging entrypoint registers the upstream tools. The build enables TLS certificate validation (`rejectUnauthorized: true`) for cloud MQTT. Signing uses operator-supplied credentials.

* **Bambu MCP licensing:** Upstream's MIT license, README, and attribution to `griches` are included in `/opt/bambu`. The fork describes its MIT grant for original additions and notes licensing uncertainty for the inherited base; the base README currently labels itself MIT. Review that provenance before redistributing a combined image. [Fork credits and license](https://github.com/dylansantwani/bambu-cloud-mcp/blob/958e3f00b37d2853ba145d5e112aa910b4aa3d28/README.md#license) · [Base repository](https://github.com/griches/bambu-mcp#license)
* **FFmpeg licensing:** Compiled under LGPL-2.1 without GPL or nonfree components; `LICENSE.md` and `COPYING.LGPLv2.1` are included in `/opt/ffmpeg`.

### GitHub Actions CI and publishing

New GHCR packages default to private, even for a public source repository. For anonymous Unraid installs, after the first successful publish open the package’s **Package settings → Change visibility → Public**. Verify with a signed-out Docker client by pulling the exact image from the generated XML before distributing the template. A private package requires the registry login. [GitHub Container Registry visibility](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#pushing-container-images)

* **Pushes to other branches and pull requests:** Run validation and the offline smoke suite only. No GHCR package or release is published.
* **Pushes to `main`:** Each passing push publishes `sha-<12-char-sha>` and the Unraid template. The current branch head also updates `:main`.
* **Pushed release tags:** Use a Docker-compatible `v*` tag such as `v1.0.0`. After tests pass, the `publish` job pushes the tested image to GHCR under the release tag and uploads a generated installable `my-bambu-mcp.xml` (rendered by `unraid/render-template.py` with the rolling stable `:latest` tag) in the `unraid-template` Actions artifact. The highest stable `vMAJOR.MINOR.PATCH` Git tag also publishes `:latest`. Prereleases and backfilled older versions keep their version tags. The `release` job then attaches `my-bambu-mcp.xml` to the corresponding GitHub Release (creating the release if missing).
* **Manual publish runs (`workflow_dispatch` with `publish` enabled):** After tests pass, publishes the tested image to GHCR under a commit-specific tag (`sha-<12-char-sha>`) and uploads the stable-channel `my-bambu-mcp.xml` in the `unraid-template` Actions artifact.
