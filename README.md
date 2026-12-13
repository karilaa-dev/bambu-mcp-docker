# Bambu Lab for ChatGPT

Run one Docker container on a network that can reach your printers. ChatGPT connects to its `/mcp` endpoint over HTTPS with OAuth. The connector talks directly to each printer over LAN. It uses MQTT over TLS for status and commands, implicit FTPS for files, and TLS JPEG or RTSPS for the camera.

[Tool reference](docs/tools.md) · [Operations and troubleshooting](docs/operations.md) · [Unraid template](unraid/bambu-mcp.xml)

## Choose a tool profile

The default profile combines related operations and keeps setup in the browser or container console. Set `BAMBU_TOOL_PROFILE` before starting the container.

| Profile | Tools | Access |
| --- | ---: | --- |
| `read-only` | 4 | Check status and AMS, get a camera frame, browse files and inspect saved projects |
| `standard` | 14 | Everything above, plus camera release, file transfers and management, print controls, lights and filament changes |
| `advanced` | 35 | All of the above, plus multi-printer jobs, hardware settings, movement, calibration, raw G-code and firmware commands |

Each grant covers **all configured printers and the shared folder**. Keep the connector private. After changing profiles, recreate the container, reconnect in ChatGPT and refresh the tool list. Tools outside the active profile cannot be called by name.

## Set up the connector

1. Reserve an IPv4 address for the printer. Record its serial number, model and eight-character access code from its network settings. Enable LAN Liveview for the camera. The connector does not change the printer’s network mode. Firmware can restrict some controls. See [Bambu Lab’s guidance on third-party access](https://blog.bambulab.com/updates-and-third-party-integration-with-bambu-connect/).

2. Choose a dedicated HTTPS origin and forward the entire origin to the connector’s HTTP port. Keep printer ports private. Create a private `oauth.json` with the public MCP URL, a random client secret such as the output of `openssl rand -hex 32`, and the exact redirect URI shown in ChatGPT. Give the container user read access to this file. The image defaults to UID 99 and GID 100.

```json
{
  "server_url": "https://bambu.example.com/mcp",
  "oauth_client_id": "chatgpt",
  "oauth_client_secret": "<generated client secret>",
  "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"]
}
```

3. Build and run the container from this checkout. The example binds to loopback for a reverse proxy running on the Docker host.

```sh
docker build -t bambu-mcp:local .
docker run -d --name bambu-mcp --init \
  -p 127.0.0.1:8000:8000 \
  -v bambu-config:/config -v bambu-files:/files \
  --mount type=bind,src="$PWD/oauth.json",dst=/config/oauth.json,readonly \
  bambu-mcp:local
```

4. In ChatGPT, use `server_url` as the connector URL. Select OAuth and enter the configured client ID and secret. On the browser setup page, unlock setup with that secret when prompted. Enter the serial, IP address, model and printer access code. The connector checks the device certificate and verifies the code over FTPS. Review the permissions and approve to save the printer. Keep credentials out of chat.

5. Ask ChatGPT to check the printer status. With multiple printers, use `get_status` with `{"view":"printers"}` for IDs and connection state. A usable FTPS or camera connection can remain available when MQTT is offline.

For **Compose**, copy [.env.example](.env.example) to `.env`. Set `CONFIG_DIR` to a writable directory containing `oauth.json`. Optionally set `FILES_DIR` to your slicer output directory. Run `docker compose up -d --build`. The default host binding is `127.0.0.1:8000`.

For **Unraid**, put `oauth.json` in the appdata directory and use the [template](unraid/bambu-mcp.xml). Its `:latest` tag follows published stable releases. To run this checkout before a release, select the image you built locally.

## Repeated previews

**Live camera** — `get_camera_frame` returns a JPEG and its capture time. All requests for the same physical printer share one live stream across ChatGPT sessions. A frame less than one second old can be reused. Ask for `{"fresh":true}` to wait for the next frame on the same stream. Concurrent fresh requests share that frame.

Idle streams close after 30 seconds by default. Use `release_camera` to free the slot immediately in the standard or advanced profile. Run one connector instance per set of printers. Other containers and viewers such as Bambu Studio and Handy can still occupy the printer’s limited camera slots.

**Saved project** — `inspect_file` with `{"path":"/bracket.gcode.3mf","view":"preview","plate":1}` returns the stored thumbnail with plate and filament details. This uses the file transfer connection and consumes no live camera slot.

## From a file to a print

1. Attach a sliced project in a compatible ChatGPT client, or put it in the shared folder with a command such as `docker cp bracket.gcode.3mf bambu-mcp:/files/bracket.gcode.3mf`. Use `upload_file` for either source. For the shared folder, a verified background upload looks like this.

```json
{"local_path":"bracket.gcode.3mf","remote_path":"/bracket.gcode.3mf","verify":true,"background":true}
```

2. Check `get_transfer` for `completed`. Verification reads the file back and compares SHA-256. Replacement requires explicit `overwrite`. Uploading never starts a job.
3. Use `inspect_file` to check which plates are sliced. Use `get_status` with `{"view":"ams"}` to check available trays. A model-only STL or unsliced 3MF needs a slicer first.
4. When ready to print, use `start_print` with the full path and selected plate. This example selects AMS tray 0.

```json
{"file":"/bracket.gcode.3mf","plate":1,"ams_mapping":[0]}
```

A command acknowledgment indicates acceptance. Check `get_status` for actual progress. If the result is uncertain, check the printer before repeating any command.

## Upgrading to 2.0

Back up `/config` and keep the existing mounts, HTTPS origin and OAuth client configuration. **Bambu Cloud support has been removed.** Account login, discovery, remote control and automatic fallback are gone. The connector ignores any old `/config/bambu/cloud.json` file. Remove that file from your own installation when you no longer need it. Existing LAN entries in `cameras.json` and `printers.json` are supported. A printer previously configured only through an account needs LAN enrollment.

Rebuild and recreate the service, reconnect in ChatGPT and refresh the tool list. Tool names and arguments have changed. Use `get_status` for printer discovery and diagnostics, `inspect_file` for file details and thumbnails, and `control_print` for pause, resume and speed. Cancellation remains a separate `stop_print` action. The [tool reference](docs/tools.md) covers the current schemas.
