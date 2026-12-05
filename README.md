# Bambu Lab MCP over HTTP

A single Docker container serves the original Bambu MCP app’s 31 tools at `/mcp` over Streamable HTTP. This includes printer management, status, print control, AMS, hardware, G-code, cloud, camera, signing and SD file transfers. The app authenticates ChatGPT using OAuth and labels its inspection tools read-only. Print starts, file transfers and other actions carry write annotations.

## Run with Docker

Create a private `oauth.json` with the public MCP URL and a predefined ChatGPT client. Generate a random client secret, set the file owner to the container user (default UID 99), and set permissions to `0400`.

```json
{
  "server_url": "https://bambu.example.com/mcp",
  "oauth_client_id": "chatgpt",
  "oauth_client_secret": "<generated client secret>",
  "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"]
}
```

Use the exact redirect URI shown in ChatGPT. Replace the printer serial, model and local address below with yours. The LAN address enables file transfers and camera setup during connection.

```sh
docker build -t bambu-mcp:local .
docker run -d --name bambu-mcp --init \
  -p 127.0.0.1:8000:8000 \
  -e BAMBU_PRINTER_SERIAL=YOUR_SERIAL -e BAMBU_PRINTER_MODEL=P1S \
  -e BAMBU_ONBOARDING_LAN_IP=192.168.1.50 \
  -v bambu-config:/config -v bambu-files:/files \
  --mount type=bind,src="$PWD/oauth.json",dst=/config/oauth.json,readonly \
  bambu-mcp:local
```

Forward the public HTTPS origin to port 8000. In ChatGPT, enter `server_url`, select **OAuth**, and supply `oauth_client_id` and `oauth_client_secret`. Selecting **Connect** opens the app’s printer setup page.

- For **Bambu Cloud**, enter the email for the Bambu account that owns the printer, then the code Bambu sends. Enter an authenticator code if prompted. If Bambu accepts your code but cannot supply your account ID, the form shows where to find it in Bambu Studio. You can finish printer verification in the same session.
- For **LAN**, enter the eight-character access code from the printer’s network settings. The app verifies it directly with the printer. Choose this for SD file transfers or the LAN camera.

You can set up both before approving ChatGPT access. The saved connection is available immediately. Call `list_printers` to get its ID.

## Upload and print a file

Copy the sliced file to the container’s shared volume:

```sh
docker cp bracket.gcode.3mf bambu-mcp:/files/bracket.gcode.3mf
```

Call **`upload_file` once** with the printer ID and the path inside the container:

```json
{"printer":"my-p1s","local_path":"/files/bracket.gcode.3mf","remote_path":"/bracket.gcode.3mf"}
```

The container streams the whole file to the printer over LAN FTPS. Only the paths travel in the MCP request. To share a slicer output directory directly, replace `-v bambu-files:/files` with `-v /path/to/sliced-files:/files`. The container user needs read access for uploads and write access for downloads.

Call `start_print` when you’re ready. For example, for plate 1 using AMS tray 0:

```json
{"printer":"my-p1s","path":"/","file":"bracket.gcode.3mf","plate":1,"ams_mapping":[0]}
```

## Compose and Unraid

For Compose, copy `.env.example` to `.env`, enter the printer serial, model and optional LAN address, and place `oauth.json` in the writable `CONFIG_DIR`. Set `FILES_DIR` to share a slicer output directory. Run `docker compose up -d --build`. The host binding defaults to `127.0.0.1:8000`. Set `MCP_BIND` and `MCP_PORT` to change it.

For Unraid, install the [container template](unraid/bambu-mcp.xml), select the HTTP port, and set the appdata, file directory and printer fields. When installing from this checkout before a published release, build locally and set **Repository** to `bambu-mcp:local`.

See [operations](docs/operations.md) for settings, diagnostics, tests and image provenance.
