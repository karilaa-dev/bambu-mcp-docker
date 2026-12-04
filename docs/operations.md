# Operations, Advanced Setup, and Maintenance

This guide covers alternative deployment methods, optional write and LAN tools, secret management, diagnostics, updates, CI publishing, and licensing provenance for **Bambu Cloud MCP for Unraid**. For the standard Unraid installation using the public GHCR image and checked-in template, see [README.md](../README.md).

## Workspace policies and access model

* Every user allowed to use the ChatGPT plugin acts through the same Bambu Cloud account. Limit plugin access to intended users.
* Check workspace policy before enabling write actions (`start_print`). OpenAI documents full custom MCP and write actions for Business and Enterprise/Edu on ChatGPT web; Pro custom MCP access and deep research are limited to read/fetch. Workspace admins can further limit plugins, actions, and who can install them. [ChatGPT plan and action support](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
* Stdio requires a **single active runtime per tunnel ID**, including during upgrades. Choose one deployment method per tunnel ID and stop the previous container before starting a replacement. [Upstream stdio deployment limits](https://github.com/openai/tunnel-client/blob/v0.0.22/docs/configuration.md#stdio-deployment-limits)
* Appdata must be writable by the container (default `99:100`). The container leaves its host permissions unchanged. New credential files are private to the container UID.
* Plaintext secrets are stored in `/config/bambu/cloud.json` (Bambu access/refresh tokens; discovery also writes `printers.json`), `/config/runtime-key` (mode `0600`), and optionally `/config/bambu/cameras.json` (LAN IP and Access code). Protect appdata and backups as secrets.

## Alternative deployment methods

### Build locally on Unraid (without GHCR)

From a checkout on Unraid, prepare the dedicated appdata directory, build the local image, and install the template:

```sh
install -d -o 99 -g 100 /mnt/user/appdata/bambu-mcp
docker build --platform linux/amd64 -t bambu-mcp:local .
mkdir -p /boot/config/plugins/dockerMan/templates
cp unraid/bambu-mcp.xml /boot/config/plugins/dockerMan/templates/bambu-mcp.xml
```

Under **Docker → Add Container → Template**, select **bambu-mcp**, change **Repository** to `bambu-mcp:local`, set the OpenAI tunnel ID, and apply.

### Docker Compose

With the Compose plugin installed, copy the example environment file once, set `CONTROL_PLANE_TUNNEL_ID` (and `IMAGE` if using a published GHCR tag instead of `bambu-mcp:local`), and start the service. Keep the runtime API key and Bambu password out of `.env`.

```sh
install -d -o 99 -g 100 /mnt/user/appdata/bambu-mcp
cp -n .env.example .env
nano .env
docker compose up -d --no-build
```

Build first (`docker build --platform linux/amd64 -t bambu-mcp:local .`) if using the default `IMAGE=bambu-mcp:local`.

### Plain Docker

Substitute a published GHCR image tag in place of `bambu-mcp:local` if not building locally. Paste the non-secret tunnel ID when prompted:

```sh
install -d -o 99 -g 100 /mnt/user/appdata/bambu-mcp
read -r -p 'OpenAI tunnel ID: ' CONTROL_PLANE_TUNNEL_ID
docker run -d --name bambu-mcp --init --user 99:100 --restart unless-stopped \
  --cap-drop ALL --security-opt no-new-privileges --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,mode=1777 \
  -v /mnt/user/appdata/bambu-mcp:/config \
  -e CONTROL_PLANE_TUNNEL_ID="$CONTROL_PLANE_TUNNEL_ID" \
  -e ENABLE_START_PRINT=false bambu-mcp:local
```

### Private GHCR pulls on Unraid

If your GHCR package is private, authenticate Docker before pulling or upgrading:

```sh
docker login ghcr.io
```

Enter your GitHub username and a classic personal access token with `read:packages` and access to the package. If Unraid loses registry credentials on reboot, sign in again before pulling an update. [GitHub Container Registry authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

## Login details, external secret managers, and key rotation

* `bambu login` asks for the Bambu region and the account used in Bambu Handy. The default login method sends an email code; the password method masks input with `*` and handles email verification or authenticator challenges. Always enter codes in a private console.
* `bambu tunnel-key` masks input with `*` and atomically writes `/config/runtime-key` (mode `0600`).
* **External secret manager:** Mount your key file read-only so it is readable by the container UID, and set `TUNNEL_KEY_FILE` to its absolute container path. With the template key blank the runtime reads the mounted file. A nonempty template key (`CONTROL_PLANE_API_KEY`) takes precedence over the file. Docker inspection and Unraid’s saved template expose its value to administrators.
* **Rotating the runtime key:** Edit the template key and apply, or for file-based setups run `bambu tunnel-key` again (or update the mounted `TUNNEL_KEY_FILE` at its source), restart `bambu-mcp`, verify polling with `bambu diagnose`, and then revoke the old key in [Platform API keys](https://platform.openai.com/settings/organization/api-keys).

## Start a file already on the SD card (`start_print`)

Set `ENABLE_START_PRINT=true` in the Unraid template or Compose environment. Apply the template (or run `docker compose up -d --no-build --force-recreate`, or recreate the plain Docker container with the same mount), then refresh the tool list in ChatGPT. To disable printing, restore `false` and recreate.

The server registers exactly one write tool, `start_print`, only when explicitly enabled. It requires **one printer ID (`printer-SERIAL`), the exact directory, and a sliced filename**. For a sliced `.3mf` it also requires the 1-based `plate` and the slicer-to-AMS `ams_mapping`. The server selects connected cloud MQTT first, or connected LAN MQTT when cloud is unavailable at dispatch. The server never retries a print on the other route. Example shape of a **real write request**:

```json
{"printer":"printer-YOUR_SERIAL","file":"bracket.gcode.3mf","path":"/cache/","plate":1,"ams_mapping":[0],"use_ams":true}
```

Use the actual directory, plate, and material mapping for your job. A sliced `.gcode` file takes the same `printer`, `path`, and `file` fields. Uploading, slicing, arbitrary G-code, bulk starts, and signing are outside the exposed catalog.

Tool annotations describe an action to the client; registration controls availability, and ChatGPT's confirmation behavior depends on workspace settings. Verify the printer, clear bed, and file before authorizing a start. After a timeout, inspect actual printer state before retrying. Account permissions, firmware authorization, and model-specific SD paths can prevent the printer from accepting a start even when status works.

## Local MQTT, SD listing and chamber camera

Assign the printer a stable IPv4 address reachable from the container.

* **Single printer via environment variables (recommended on Unraid):** Set `BAMBU_PRINTER_SERIAL`, `BAMBU_LAN_IP`, and `BAMBU_LAN_ACCESS_CODE` (plus `BAMBU_PRINTER_MODEL` if `start_print` is enabled) in the Unraid template or Compose environment and apply. If you have multiple cloud printers and want to keep cloud auto-discovery enabled while configuring one LAN printer via environment variables, set `BAMBU_LAN_SERIAL` (and optionally `BAMBU_LAN_MODEL`) instead of `BAMBU_PRINTER_SERIAL`. Setting `BAMBU_LAN_ACCESS_CODE` in the template stores it in Unraid settings and exposes it via Docker inspection, with the same tradeoff as `CONTROL_PLANE_API_KEY`.
* **Multiple printers or file-only storage (`bambu lan`):** In the container's Unraid Console, run the command below using the printer's **serial from its label** and its IPv4 address, supply its model for local printing, and enter its 8-character **Access code** at the masked prompt, then restart the container and refresh ChatGPT's tool list. Repeat for additional printers.

```sh
bambu lan YOUR_SERIAL 192.168.1.50 P1S
```

This saves the IP, Access code, and optional model in `/config/bambu/cameras.json`. Environment LAN settings take precedence over matching serials in `cameras.json`. After a restart, each configured printer gets an independent local MQTT connection on TCP 8883. Use the stable `printer-SERIAL` from `list_printers` for every tool. Existing `cloud-SERIAL` and `lan-SERIAL` IDs still select specific MQTT connections. An untargeted single-printer read or an `all` read queries each physical printer once, preferring an available cloud route. Local printing requires a model from `BAMBU_PRINTER_MODEL` / `BAMBU_LAN_MODEL` or supplied to `bambu lan`.

Both `list_files` and `get_camera_frame` use the configured LAN address with any of these IDs, even if local MQTT is unavailable. Each protocol needs its own firmware support and reachable port.

* **SD card (`list_files`):** Uses upstream implicit FTPS on TCP 990 plus the printer's passive data port. Try listing `/` and then `/cache/`. Firmware must allow local FTPS in cloud mode; if unavailable, a known SD path can still be supplied to `start_print`.
* **Camera (`get_camera_frame`):** Returns one JPEG snapshot with **LAN Mode Liveview** enabled on the printer. Uses TCP 6000 on A1 / A1 Mini / P1P / P1S models, and RTSPS over TCP 322 (`rtsps://bblp:<Access code>@<IP>:322/streaming/live/1`, or the printer's reported `ipcam.rtsp_url`) decoded by a minimal FFmpeg build on X1 / X2D / P2S / H2 / H3 models. If the model is unset, the server tries port 6000 first and falls back to RTSPS port 322. Both paths accept the printer's self-signed TLS certificate; use a trusted LAN and verify the configured IP.

## Diagnostics and health semantics

| Observation | What to check |
| --- | --- |
| Setup incomplete | Run `docker logs --tail 50 bambu-mcp` and `docker exec bambu-mcp bambu check`. Check that the configured UID:GID can write to appdata. Restart after login/key setup; recreate after environment changes. |
| First poll in progress after restart | If `bambu diagnose` shows `ready: true`, a running child, `state: polling` and zero failures, wait for the first poll to complete and run the command again. An idle poll normally waits 30 seconds. Use `bambu diagnose` to inspect the running container rather than starting a second runtime. |
| Tunnel unhealthy | `bambu diagnose` in Console shows runtime readiness, MCP observations, and poll state. Check the key file, tunnel ID, organization, **Tunnels Read + Use** permission, DNS, clock, and outbound HTTPS to `api.openai.com`. |
| Healthy but no tools or printers | Docker health requires the runtime's ready flag, a running stdio child, and an observed successful poll with no current poll failures. Stdio protocol evidence appears after client discovery. Then use `list_printers` and `get_status` to verify Bambu separately. Check workspace association and plugin/tool permissions. |
| Email code accepted, then MQTT account lookup returns 403 | If automatic account ID lookup fails, open **Help → Show Configuration Folder** in Bambu Studio while signed into the same account. Enter the numeric directory name under `user/` for that account at the console prompt. A blank response cancels without changing saved credentials. |
| Login saved, then printer discovery returns HTTP 403 | Set `BAMBU_PRINTER_SERIAL` to the printer serial in the template or Compose configuration and recreate the container. This selects one printer over authenticated cloud MQTT. If printing is enabled, also set `BAMBU_PRINTER_MODEL` to the model on the printer. The broker still requires account access. Verify receipt of printer data using `get_status`. |
| Login fails or no cloud printers connect | Verify Bambu Handy account, binding, region, printer online status, outbound HTTPS to Bambu account services, and TLS MQTT on TCP 8883 to the regional broker. Retry `bambu login` for expired credentials. Restart to rerun discovery after an outage. |
| LAN reads fail | Check model, IP reservation, Access code, Liveview/FTPS support, VLAN routing, and passive FTPS firewall rules. Keep the container on bridge networking. |
| Print rejected | Inspect the returned printer reply, SD directory, sliced file, and firmware authorization. Use the vendor-supported workflow when firmware rejects a third-party command. |

`bambu health` exits zero for tunnel readiness/polling and nonzero while unavailable. `bambu check` is an offline configuration check. Docker's restart policy restarts an exited service, while an unhealthy healthcheck probe alone does not trigger a restart. Keep runtime debug and raw HTTP logging off when working with credentials. [Official health semantics](https://github.com/openai/tunnel-client/blob/v0.0.22/docs/health.md)

## Upgrading a running container

Back up `/mnt/user/appdata/bambu-mcp` securely before upgrading. Because stdio allows only one active runtime per tunnel ID:

1. Stop the existing `bambu-mcp` container first.
2. In Unraid, choose **Edit**, change **Repository** to the new image tag and click **Apply**. This recreates the container with its saved tunnel ID, appdata path and tool settings. For a moving tag such as `:latest`, use the Docker tab's image update action when a new image is available.
3. Run `docker exec bambu-mcp bambu diagnose` and test `get_status` from ChatGPT.

For Compose with a published image, set `IMAGE` in `.env`, run `docker compose pull`, then `docker compose up -d --no-build`. For plain Docker, pull the new image, remove the stopped container, and repeat the original run command with the new image and the same settings and bind mount.

## Build inputs, licensing, and provenance

| Input | Pin and packaging |
| --- | --- |
| Bambu MCP | Package 2.0.0, commit `958e3f00b37d2853ba145d5e112aa910b4aa3d28`. Upstream has no published Git tag or GitHub release at this revision. Built from a checksum-verified archive using its npm lockfile. [Pinned source](https://github.com/dylansantwani/bambu-cloud-mcp/tree/958e3f00b37d2853ba145d5e112aa910b4aa3d28) |
| OpenAI tunnel | Official `tunnel-client-runtime` v0.0.22 Linux amd64 release ZIP with pinned SHA-256. The narrow binary provides `run`, `--help`, and `--version`; this image supplies its own setup and diagnostic commands. [Release assets and checksums](https://github.com/openai/tunnel-client/releases/tag/v0.0.22) |
| RTSPS camera decoder | Official FFmpeg 7.1.6 source tarball with pinned SHA-256, compiled minimally (LGPL-2.1, GnuTLS, RTSP/RTSPS, H.264/HEVC/MJPEG) with no extra runtime apt packages. |
| Local MQTT trust | The image verifies the printer certificate against the configured serial and the checksum-pinned public [Bambu Studio printer CA bundle](https://github.com/bambulab/BambuStudio/blob/0fb12db2029d38b100d9498c2af309c347a40946/resources/cert/printer.cer). Cloud MQTT uses its normal public trust roots. |
| Base image | Digest-pinned Node 22 Bookworm slim. The CA bundle comes from Debian at build time and can change on a fresh build. The final runtime stage includes that bundle, compiled JS, production dependencies, and tunnel binary; `npm ci`, TypeScript compilation, and `unzip` run only in build stages. |

The packaging entrypoint registers a limited tool catalog and calls upstream discovery, login, status, FTPS, camera, and MQTT functions. The build enables TLS certificate validation (`rejectUnauthorized: true`) for cloud MQTT and omits upstream's signing key module.

* **Bambu MCP licensing:** Upstream's MIT license, README, and attribution to `griches` are included in `/opt/bambu`. The fork describes its MIT grant for original additions and notes licensing uncertainty for the inherited base; the base README currently labels itself MIT. Review that provenance before redistributing a combined image. [Fork credits and license](https://github.com/dylansantwani/bambu-cloud-mcp/blob/958e3f00b37d2853ba145d5e112aa910b4aa3d28/README.md#license) · [Base repository](https://github.com/griches/bambu-mcp#license)
* **OpenAI tunnel licensing:** The Apache-2.0 tunnel license, `NOTICE`, dependency notices, and SPDX inventory are included in `/opt/tunnel`. [Tunnel license](https://github.com/openai/tunnel-client/blob/v0.0.22/LICENSE)
* **FFmpeg licensing:** Compiled under LGPL-2.1 without GPL or nonfree components; `LICENSE.md` and `COPYING.LGPLv2.1` are included in `/opt/ffmpeg`.

## Updating pins, local testing, and CI publishing

To update upstream inputs:

1. Inspect the new Bambu commit, lockfile, license, auth store, MQTT, and tool implementations; download its codeload archive and compute `sha256sum`.
2. Verify the new official `tunnel-client-runtime` ZIP against its release checksum, inspect `run --help`, and verify stdio and health semantics.
3. Update URLs, checksums, and (if needed) the Node base digest in `Dockerfile`, and update the pinned versions above.
4. Build and run the same offline smoke suite used in CI:

```sh
docker compose config --quiet
docker build --platform linux/amd64 -t bambu-mcp:local .
tests/run.sh
```

The smoke suite uses disposable appdata, synthetic credentials, mock login and printer interfaces, and a loopback poll fixture inside containers with external networking disabled.

### GitHub Actions CI and publishing

New GHCR packages default to private, even for a public source repository. For anonymous Unraid installs, after the first successful publish open the package’s **Package settings → Change visibility → Public**. Verify with a signed-out Docker client by pulling the exact image from the generated XML before distributing the template. A private package requires the registry login described above. [GitHub Container Registry visibility](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#pushing-container-images)

* **Pushes to other branches and pull requests:** Run validation and the offline smoke suite only. No GHCR package or release is published.
* **Pushes to `main`:** Each passing push publishes `sha-<12-char-sha>` and the Unraid template. The current branch head also updates `:main`.
* **Pushed release tags:** Use a Docker-compatible `v*` tag such as `v1.0.0`. After tests pass, the `publish` job pushes the tested image to GHCR under the release tag and uploads a generated installable `my-bambu-mcp.xml` (rendered by `unraid/render-template.py` with the rolling stable `:latest` tag) in the `unraid-template` Actions artifact. The highest stable `vMAJOR.MINOR.PATCH` Git tag also publishes `:latest`. Prereleases and backfilled older versions keep their version tags. The `release` job then attaches `my-bambu-mcp.xml` to the corresponding GitHub Release (creating the release if missing).
* **Manual publish runs (`workflow_dispatch` with `publish` enabled):** After tests pass, publishes the tested image to GHCR under a commit-specific tag (`sha-<12-char-sha>`) and uploads the stable-channel `my-bambu-mcp.xml` in the `unraid-template` Actions artifact.

## Reference links

* [Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
* [ChatGPT custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server)
* [Platform tunnel settings](https://platform.openai.com/settings/organization/tunnels)
* [Platform API keys](https://platform.openai.com/settings/organization/api-keys)
