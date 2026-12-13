# Operating the connector

[Installation](../README.md) · [Tool reference](tools.md)

## Architecture

The HTTP adapter in `app/server.mjs` defines the tools for the active profile and serves stateless MCP requests. A shared `Fleet` keeps one MQTT session per printer serial, a `CameraPool` owns the live streams, and each printer has a queue for FTPS transactions. The tool handlers call these clients directly. The only MCP endpoint is the one facing ChatGPT.

Each printer connection uses the `bblp` username and the printer’s access code. The MQTT client subscribes to `device/<serial>/report` and publishes to `device/<serial>/request`. It matches replies by printer, command, section and sequence number. It merges partial status reports into a full snapshot and shares one refresh among concurrent callers. On disconnection, the client clears the snapshot and reconnects with backoff. File and camera operations can still run if their own printer ports remain available.

### Network requirements

| From the connector to | Protocol | Use |
| --- | --- | --- |
| Printer | TLS TCP 8883 | LAN MQTT |
| Printer | Implicit FTPS TCP 990 and negotiated passive data ports | Storage, project inspection and LAN verification |
| Printer | TLS TCP 6000 | JPEG liveview on A1 and P1 families |
| Printer | RTSPS TCP 322 | X1, X2D, P2 and H2 family liveview |
| ChatGPT attachment service | HTTPS 443 | Optional attachment retrieval |

Only the reverse proxy needs to reach the connector’s HTTP port 8000. Keep printer ports private. FTPS uses the control connection’s peer address for passive data, even if the printer advertises an unusable address. All LAN TLS connections validate the printer certificate against the serial and the bundled [Bambu Studio CA](https://github.com/bambulab/BambuStudio/blob/0fb12db2029d38b100d9498c2af309c347a40946/resources/cert/printer.cer). Some X2D cameras send only the device certificate. The connector obtains the missing intermediate from a verified MQTT or FTPS handshake for the same serial. It checks the camera certificate before transmitting credentials.

The implementation follows [Bambu Studio command definitions](https://github.com/bambulab/BambuStudio/blob/master/src/slic3r/GUI/DeviceManager.cpp), [LAN protocol observations](https://github.com/sksat/bambu-rs/blob/main/docs/protocol.md), [MQTT message examples](https://synman.github.io/bambu-printer-manager/mqtt-protocol-reference/) and [liveview protocol notes](https://github.com/Doridian/OpenBambuAPI/blob/main/video.md). These protocols vary by firmware. Check [Bambu Lab’s guidance on third-party access](https://blog.bambulab.com/updates-and-third-party-integration-with-bambu-connect/) when a printer reports status but rejects control.

## Configuration

| Setting | Default and purpose |
| --- | --- |
| `CONFIG_DIR`, `FILES_DIR` | Compose host directories for persistent `/config` and shared `/files`. A blank `FILES_DIR` selects a named volume. |
| `PUID`, `PGID` | Compose container user and group, default `99:100`. |
| `MCP_BIND`, `MCP_PORT` | Compose host binding, default `127.0.0.1:8000`. |
| `MCP_ALLOWED_ORIGIN` | Exact trusted value for clients that send an `Origin` header. Unset rejects requests with an Origin. |
| `BAMBU_OAUTH_CONFIG` | Private OAuth client configuration. Defaults to `/config/oauth.json`. |
| `BAMBU_MCP_CONFIG_DIR` | Printer configuration directory inside the image. Defaults to `/config/bambu`. |
| `BAMBU_TOOL_PROFILE` | `standard` by default. Choose `read-only` or `advanced` for the other [tool sets](tools.md). |
| `BAMBU_PRINTER_SERIAL`, `BAMBU_ONBOARDING_LAN_IP` | Optional serial and IPv4 address to prefill browser setup. Setup requires the connector client secret if either is absent or the requested target changes. |
| `BAMBU_PRINTER_MODEL` | Optional model hint for browser setup. |
| `BAMBU_LAN_SERIAL`, `BAMBU_LAN_MODEL` | Manual printer serial and optional model. The serial can fall back to `BAMBU_PRINTER_SERIAL`. The model can fall back to `BAMBU_PRINTER_MODEL` for the matching serial. |
| `BAMBU_LAN_IP`, `BAMBU_LAN_ACCESS_CODE` | A manual printer also requires its IPv4 address and eight-character access code. Keep the populated environment private. |
| `BAMBU_CAMERA_IDLE_MS` | `30000` by default. Allowed range 1000–600000 ms. |
| `BAMBU_CAMERA_MAX_AGE_MS` | `1000` by default. Allowed range 0–10000 ms. Zero always waits for the next frame. |
| `BAMBU_PRINTER_CA` | Optional path inside the container to an additional trusted PEM CA bundle. Keep serial verification enabled. |

Keep `/config` writable by the container and private on the host. Browser and console setup store LAN settings in `/config/bambu/cameras.json`. Existing manual LAN printers in `printers.json` retain their IDs and names. The connector writes credential files with mode `0600`. Environment values take precedence for the same serial. Use a stable IP address for each printer and supply a model such as `X2D` to select the right stream and print protocol.

### OAuth

Forward the full origin, including discovery, authorization, login, token and `/mcp` routes. The metadata uses the public HTTPS URL regardless of the internal proxy address. Use the exact callback in ChatGPT’s [OAuth client configuration](https://developers.openai.com/apps-sdk/build/auth/). Missing or invalid OAuth configuration blocks normal startup. For isolated tests only, `BAMBU_ALLOW_UNAUTHENTICATED=true` allows access when the default OAuth file is absent and no custom location was selected.

The connector stores keyed token hashes in `/config/oauth-tokens.sqlite`. Access tokens last one hour. A refresh replaces the token pair and renews the 30-day refresh window. Grants are tied to the resource URL, client ID, client secret, configured serial and tool profile. After changing profiles, reconnect in ChatGPT and refresh the tool list. To invalidate existing grants, rotate the OAuth client secret and restart. Printer credentials are independent. To reset these too, stop the container, back up and remove the saved printer settings, and remove any matching environment credentials.

During browser setup, the connector verifies the serial and access code over FTPS before showing a consent screen. Going back clears the verification. Approving saves the printer and refreshes the connections immediately. The selected permissions cover all printers on this connector and the shared directory. Use separate configurations for separate trust boundaries.

### Console setup

```sh
docker exec -it bambu-mcp bambu lan SERIAL 192.168.1.50 X2D
docker exec bambu-mcp bambu check
docker restart bambu-mcp
```

The prompt masks the access code. The console validates the setting formats and saves them without connecting. `bambu check` checks for a local configuration. `bambu health` checks HTTP readiness. Use `get_status` to confirm the actual printer connection after restarting. Repeat the LAN command for each additional serial. Use `docker exec bambu-mcp bambu remove SERIAL` to remove a saved printer, then restart. Remove environment-configured printers from the container configuration and recreate the container.

## Camera lifecycle

Run a single connector process for the same set of printers. The pool is process-local. It shares a stream across all HTTP requests for a serial. The first caller opens the camera. Pending callers share the next JPEG. A fresh request never creates a second stream. A change in credentials, stream path or IP discards the old frame and closes the previous session before reopening.

A1/P1 streams use a length-prefixed JPEG parser. For RTSPS, Node verifies the printer over TLS. One FFmpeg process receives RTSP through a single-use loopback connection and emits up to two JPEGs per second. The access code reaches FFmpeg through stdin. For the X2D, the relay substitutes the secure printer URL in the RTSP request line while preserving the authentication headers, message body and binary RTCP packets. A missing frame triggers a 12-second watchdog. A waiting caller gets one reconnect attempt. The connector waits for the old socket or decoder to close and allows a one-second cooldown. Idle sessions are released automatically. `release_camera` also closes an active session.

## Storage

The connector serializes FTPS operations for each serial. Different printers can transfer concurrently. Use `/files` for regular uploads and downloads. Parent directories must exist. Printer-side rename and creation of directories require corresponding firmware support. A direct upload interrupted by a power or network failure can leave a partial remote file. Check the byte count and SHA-256 with `inspect_file` and `checksum: true` before printing it.

ChatGPT attachments and remote archives for inspection use unique temporary files under `/tmp`, removed after use. Each is limited to 512 MiB. Allow enough space on the temporary filesystem. Shared-directory transfers stream without this staging limit. Only HTTPS attachment URLs on subdomains of `oaiusercontent.com` or `files.openai.com` itself are accepted. Redirects are rejected. For unsupported clients, file types or hosts, use a shared directory.

Project inspection reads only selected ZIP entries, with size limits for metadata and 4 MiB per image. It never extracts archive paths. The connector keeps up to eight active background transfers and exposes up to 100 completed results for one hour. Results and in-progress transfers are lost on process restart. File downloads are written to `/files` and remain there.

## Troubleshooting

| Observation | Check |
| --- | --- |
| HTTP responds but no printer is shown | `GET /health` only confirms HTTP readiness. Check `bambu check`, your `/config` mount and `get_status` with `view: "printers"`. |
| Anonymous `/mcp` returns 401 | Expected for OAuth. Check the Bearer challenge, discovery routes, HTTPS origin and callback during setup. |
| Storage works but status is unavailable | Check MQTT on TCP 8883. Use `get_status` with `view: "printers"` for the connection error, then `fresh: true` for a full report. |
| A command times out | Check status and errors before repeating. A lost acknowledgment leaves the outcome unknown. The connector never replays a published write. |
| Live preview unavailable | Enable LAN liveview. Verify the printer model, address, access code and clock. Close any other viewer temporarily. Use `release_camera` before switching to another app. |
| Certificate mismatch | Confirm the IP and serial refer to the same printer. Check the installed trusted CA bundle. |
| Empty directory or FTPS failure | Check the exact remote directory, storage availability and passive data firewall rules. Try `list_files` at `/` and `/cache` separately. |
| Large transfer appears to time out | Use `background: true` and read `get_transfer`. Verify the target before starting another upload. |

## Build and test

```sh
npm ci --ignore-scripts
npm test
docker compose config --quiet
docker build -t bambu-mcp:local .
tests/run.sh
```

The local unit tests use Node 22.16 or newer. The container test script requires Docker and the OpenSSL CLI. It generates a temporary root CA, intermediate and device certificate, disables external networking and uses isolated, read-only containers with disposable writable volumes. It exercises real MQTT, FTPS, JPEG and RTSPS sockets, an H.264 decoder, HTTP tool clients, all three tool profiles, LAN enrollment and OAuth. The printer and ChatGPT attachment service are simulated. Use `IMAGE` to select another built image.

The image uses digest-pinned Node 22 Bookworm slim, `npm ci` with `package-lock.json` and checksum-pinned FFmpeg 7.1.6. FFmpeg is built with RTSP, H.264, HEVC and MJPEG support. Its `LICENSE.md` and `COPYING.LGPLv2.1` are included in `/opt/ffmpeg`.

## CI and publishing

- Pull requests and branch pushes run Compose validation, a Docker build and the offline tests. A passing push to `main` publishes a commit-specific image and updates `:main` if the commit is still the branch head.
- A pushed `v*` release tag publishes that exact image and an installable `my-bambu-mcp.xml`. The highest stable `vMAJOR.MINOR.PATCH` tag updates `:latest`. Prereleases keep their own tags. The release job attaches the template to the GitHub release.
- Manual runs with publishing enabled publish a commit-specific `sha-<12-character-sha>` image and upload the stable-channel Unraid template as a workflow artifact.
- The template follows `:latest`. Check [GitHub Container Registry visibility](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#pushing-container-images) and verify the image can be pulled anonymously before distributing it for public installs.
