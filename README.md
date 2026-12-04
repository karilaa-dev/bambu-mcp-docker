<img src="assets/icon.svg" width="64" height="64" alt="">

# Bambu Cloud MCP for Unraid

Run a private ChatGPT printer connection in one x86-64 Docker container. The official OpenAI tunnel runtime polls outbound over HTTPS and supervises a Node 22 MCP server over stdio. The server discovers printers bound to your Bambu Cloud account and connects to the regional cloud MQTT broker. Keep the printer in cloud mode. Docker bridge networking is sufficient, with no published ports, privileged mode or reverse proxy.

The default tools are `list_printers`, `get_status` and `get_version`. You can separately enable **starting a file already on the printer** and **reading the SD card or chamber camera over your LAN**. Every person allowed to use this plugin acts through the same Bambu account. Limit the plugin to the intended users.

## Prepare the tunnel

1. In Platform tunnel settings, create or select a tunnel associated with both the Platform organization and the ChatGPT workspace. Copy its complete `tunnel_…` ID. The person managing the tunnel needs **Tunnels Read + Manage**. [Platform tunnel settings](https://platform.openai.com/settings/organization/tunnels)
2. Create a separate restricted **runtime API key** with **Tunnels Read + Use** for that organization. Keep the key for the hidden console prompt below. The person selecting the tunnel in ChatGPT also needs **Tunnels Read + Use**. [Platform API keys](https://platform.openai.com/settings/organization/api-keys) · [Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
3. Check workspace policy before enabling prints. OpenAI documents full custom MCP and write actions for Business and Enterprise/Edu on ChatGPT web. Pro custom MCP access and deep research are limited to read/fetch. Workspace admins can further limit plugins, actions and who can install them. [ChatGPT plan and action support](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

## Build and start

From this checkout in an Unraid terminal, prepare a **dedicated** appdata directory and build the local image. The defaults use UID 99 and GID 100. To use a dedicated account, substitute its numeric IDs here and in Compose or the template. Mode 0700 still permits other processes running as the same UID to access the directory.

```sh
install -d -m 0700 -o 99 -g 100 /mnt/user/appdata/bambu-mcp
docker build --platform linux/amd64 -t bambu-mcp:local .
```

Choose **one** deployment method per tunnel ID. Keep the same appdata directory on replacement. Stdio requires a single active runtime, including during upgrades. [Upstream stdio deployment limits](https://github.com/openai/tunnel-client/blob/v0.0.22/docs/configuration.md#stdio-deployment-limits)

**Unraid Docker tab.** Run the following from the checkout on Unraid. Under **Docker → Add Container → Template**, select the user template **bambu-mcp**. Set the OpenAI tunnel ID and apply. The repository field refers to the image you built locally. In Advanced View, Extra Parameters controls the UID:GID. Use the Unraid Autostart toggle if you want startup managed by the Docker tab.

```sh
install -Dm644 unraid/bambu-mcp.xml /boot/config/plugins/dockerMan/templates-user/my-bambu-mcp.xml
```

**Docker Compose.** With the Compose plugin installed, copy the example once, edit the tunnel ID, then start the service. The environment file holds deployment settings. Keep the runtime key and Bambu password out of it.

```sh
cp -n .env.example .env
nano .env
docker compose up -d --no-build
```

**Plain Docker.** This equivalent uses the same local image and appdata. Paste the non-secret tunnel ID when prompted.

```sh
read -r -p 'OpenAI tunnel ID: ' CONTROL_PLANE_TUNNEL_ID
docker run -d --name bambu-mcp --init --user 99:100 --restart unless-stopped \
  --cap-drop ALL --security-opt no-new-privileges --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,mode=1777 \
  -v /mnt/user/appdata/bambu-mcp:/config \
  -e CONTROL_PLANE_TUNNEL_ID="$CONTROL_PLANE_TUNNEL_ID" \
  -e ENABLE_START_PRINT=false bambu-mcp:local
```

## First login and connection

On an empty mount the container stays up for console access and reports unhealthy after the health-check grace period. The log identifies the first missing setting. Startup never prompts or creates placeholder credentials.

Open the container's **Console** in Unraid and run:

```sh
bambu login
bambu tunnel-key
bambu check
exit
```

From a host terminal the equivalents are `docker exec -it bambu-mcp bambu login`, `docker exec -it bambu-mcp bambu tunnel-key`, and `docker exec bambu-mcp bambu check`.

Choose the Bambu region and the account used in Bambu Handy. The default login method sends an email code. The password method hides the password and the upstream CLI handles email verification or authenticator challenges. Enter codes in a private console. The CLI stores access/refresh credentials in `/config/bambu/cloud.json`. Discovery also writes `printers.json` there. The tunnel-key prompt hides input and atomically saves a mode-0600 `/config/runtime-key`. Protect appdata and backups as plaintext secrets.

Restart from the Docker tab or run:

```sh
docker restart bambu-mcp
docker exec bambu-mcp bambu diagnose
```

Allow time for the first control-plane poll. When ready, open **ChatGPT web → Plugins → Add custom MCP server**. Select **Tunnel**, choose the same tunnel ID, select **No authentication** for this stdio server, review access and create/install the private plugin. The runtime key authenticates the tunnel daemon to Platform. This package has no per-user OAuth server. In a chat with the plugin enabled, ask it to **list my connected printers** and then **get the status of one printer**. Successful tool discovery and a returned printer status verify more than Docker health alone. [ChatGPT custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server)

For an existing secret manager, mount its key file read-only, readable by the container UID, and set `TUNNEL_KEY_FILE` to its absolute container path. The runtime receives only `--control-plane.api-key file:/path`. Upstream also accepts a literal key in `CONTROL_PLANE_API_KEY`, but Docker environment values are visible through container inspection and can be inherited by children. This entrypoint requires a file. To rotate the default key, run `bambu tunnel-key` again, restart, verify polling, then revoke the old key.

## Start a file that is already on the SD card

Set `ENABLE_START_PRINT=true` in the template or Compose environment. Apply the template, or run `docker compose up -d --no-build --force-recreate`. For plain Docker, replace the container with the same mount and the changed environment. Refresh the tool list in ChatGPT after changing it. To disable printing, restore `false` and recreate.

The server registers exactly one write tool, `start_print`, only when explicitly enabled. It requires **one cloud printer ID, the exact directory, and a sliced filename**. For a sliced 3MF it also requires the 1-based plate and the slicer-to-AMS slot mapping. These go directly to upstream cloud MQTT print handling. Supplying them avoids upstream's FTP auto-detection against the cloud broker. For example, this is the shape of a **real write request**:

```json
{"printer":"cloud-YOUR_SERIAL","file":"bracket.gcode.3mf","path":"/cache/","plate":1,"ams_mapping":[0],"use_ams":true}
```

Use the actual directory, plate and material mapping for your job. A sliced `.gcode` file takes the same printer, directory and filename fields. Uploading, slicing, arbitrary G-code, bulk starts and signing are outside the exposed catalog. Tool annotations describe an action to the client. Registration controls availability, and ChatGPT's confirmation behavior depends on workspace settings. Verify the printer, clear bed and file before authorizing a start. After a timeout, inspect actual printer state before retrying. Account permissions, firmware authorization and model-specific SD paths can prevent the printer from accepting a start even when status works.

## Optional SD listing and camera

Give the printer a stable address reachable from the container. In its Unraid Console run the command below with the printer's **serial without the cloud- prefix** and its actual IPv4 address. Enter its eight-character WLAN access code at the hidden prompt, then restart the container and refresh ChatGPT's tool list. Repeat for other printers.

```sh
bambu lan YOUR_SERIAL 192.168.1.50
```

This saves the IP and access code in `/config/bambu/cameras.json`, keyed by serial. When at least one entry exists, the server adds `list_files` and `get_camera_frame`. Both accept a specific `cloud-SERIAL`. Targets and credentials come from local configuration. Cloud-discovered printer records have a broker hostname and an empty LAN code, so using the unmodified upstream file-list handler with those records would fail.

* **SD card** uses upstream implicit FTPS on TCP 990 and the printer's passive data port. Try listing `/` and then `/cache/`. Firmware must allow local FTPS in cloud mode. If unavailable, a known SD path can still be supplied to cloud start.
* **Camera** returns one JPEG over TCP 6000 on supported A1, A1 Mini, P1P and P1S models with **LAN Mode Liveview** enabled. RTSP models such as X1/H2 use a different protocol. These tools use upstream LAN TLS clients that accept the printer's self-signed certificate. Use a trusted LAN and verify the configured IP. [Upstream camera implementation](https://github.com/dylansantwani/bambu-cloud-mcp/blob/958e3f00b37d2853ba145d5e112aa910b4aa3d28/src/camera-client.ts)

## Diagnostics

| Observation | What to check |
| --- | --- |
| Setup incomplete | Run `docker logs --tail 50 bambu-mcp` and `docker exec bambu-mcp bambu check`. Check appdata ownership, mode 0700 and the configured user. Restart after login/key setup. Recreate after environment changes. |
| Tunnel unhealthy | `bambu diagnose` in Console shows runtime readiness, MCP observations and poll state. Check the file key, tunnel ID, organization, Tunnels Use permission, DNS, clock and outbound HTTPS to api.openai.com. |
| Healthy but no tools or printers | Docker health requires the runtime's ready flag, a running stdio child and an observed successful poll with no current poll failures. Stdio protocol evidence appears after client discovery. Then use `list_printers` and `get_status` to verify Bambu separately. Check workspace association and plugin/tool permissions. |
| Login fails or no cloud printers connect | Verify Bambu Handy account, binding, region, printer online status and outbound HTTPS to the Bambu account services plus TLS MQTT on TCP 8883 to the regional broker. Retry login for expired credentials. Restart to rerun discovery after an outage. |
| LAN reads fail | Check model, IP reservation, access code, Liveview/FTPS support, VLAN routing and passive FTPS firewall rules. Keep the container on bridge networking. |
| Print rejected | Inspect the returned printer reply, SD directory, sliced file and firmware authorization. Use the vendor-supported workflow when firmware rejects a third-party command. |

`bambu health` exits zero for tunnel readiness/polling and nonzero while unavailable. `bambu check` is an offline configuration check. Docker's restart policy restarts an exited service. An unhealthy probe alone does not trigger a restart. Keep runtime debug/raw HTTP logging off when working with credentials. [Official health semantics](https://github.com/openai/tunnel-client/blob/v0.0.22/docs/health.md)

## Build inputs, testing and updates

| Input | Pin and packaging |
| --- | --- |
| Bambu MCP | Package 2.0.0, commit `958e3f00b37d2853ba145d5e112aa910b4aa3d28`. Upstream has no published Git tag or GitHub release at this revision. Build from a checksum-verified archive using its npm lockfile. [Pinned source](https://github.com/dylansantwani/bambu-cloud-mcp/tree/958e3f00b37d2853ba145d5e112aa910b4aa3d28) |
| OpenAI tunnel | Official `tunnel-client-runtime` v0.0.22 Linux amd64 release ZIP with pinned SHA-256. The narrow binary provides `run`, `--help` and `--version`. The package supplies its own setup and diagnostic commands. [Release assets and checksums](https://github.com/openai/tunnel-client/releases/tag/v0.0.22) |
| Base | Digest-pinned Node 22 Bookworm slim. The CA bundle comes from Debian at build time and can change on a fresh build. The runtime includes that bundle, compiled JS, production dependencies and tunnel binary. npm install, TypeScript compilation and unzip run in build stages. |

The packaging entrypoint registers a limited tool catalog and calls upstream discovery, login, status, FTPS, camera and MQTT functions. The build enables certificate validation for cloud MQTT and omits upstream's signing key module. Upstream's MIT license, README and attribution to griches are in `/opt/bambu`. The fork describes its MIT grant for original additions and notes licensing uncertainty for the inherited base. The base README currently labels itself MIT. Review that provenance before redistributing a combined image. The Apache-2.0 tunnel license, NOTICE, dependency notices and SPDX inventory are in `/opt/tunnel`. [Fork credits and license](https://github.com/dylansantwani/bambu-cloud-mcp/blob/958e3f00b37d2853ba145d5e112aa910b4aa3d28/README.md#license) · [Base repository](https://github.com/griches/bambu-mcp#license) · [Tunnel license](https://github.com/openai/tunnel-client/blob/v0.0.22/LICENSE)

To update, inspect the new Bambu commit, lockfile, license, auth store, MQTT and tool implementations. Download its codeload archive and compute `sha256sum`. Check the new official runtime ZIP against the release checksum, inspect `run --help` and verify stdio and health semantics. Update both URLs and checksums in the Dockerfile, refresh the Node manifest digest if needed, and update the pins here. Build and run the same offline smoke suite as CI:

```sh
docker compose config --quiet
docker build --platform linux/amd64 -t bambu-mcp:local .
tests/run.sh
```

Tests use disposable appdata, synthetic credentials, mock login and printer interfaces, and a loopback poll fixture inside containers with external networking disabled. Back up appdata securely before replacing the running container. Stop the previous instance first, recreate with the original mount, verify `bambu diagnose`, then check a read tool from ChatGPT.

GitHub Actions tests pushes and pull requests. A `v*` release tag, or a manual run with **publish** selected, transfers the tested image to a separate GHCR publishing job. Tags publish under the release tag. Manual branch runs publish a commit-specific tag. Ordinary CI produces no package. Use local builds on Unraid unless you intentionally publish an image and change the repository field.
