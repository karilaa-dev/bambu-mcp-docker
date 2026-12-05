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

Use the exact redirect URI shown in ChatGPT.

```sh
docker build -t bambu-mcp:local .
docker run -d --name bambu-mcp --init \
  -p 127.0.0.1:8000:8000 \
  -v bambu-config:/config -v bambu-files:/files \
  --mount type=bind,src="$PWD/oauth.json",dst=/config/oauth.json,readonly \
  bambu-mcp:local
```

Forward the public HTTPS origin to port 8000. In ChatGPT, enter `server_url`, select **OAuth**, and supply `oauth_client_id` and `oauth_client_secret`. Selecting **Connect** opens the app’s printer setup page. On a fresh installation, unlock setup with the same connector client secret. Enter the serial from the printer label on the page.

- For **Bambu Cloud**, enter the email for the Bambu account that owns the printer, then the code Bambu sends. Enter an authenticator code if prompted. If Bambu accepts your code but cannot supply your account ID, the form shows where to find it in Bambu Studio. You can finish printer verification in the same session.
- For **LAN**, enter the printer’s local IPv4 address and the eight-character access code from the printer’s network settings. The app verifies it directly with the printer. Choose this for SD file transfers or the LAN camera.

Verify both connections, or explicitly skip the remaining one and review. On the review page, choose **Back to printer setup** to keep configuring, or **Allow access and return to ChatGPT** to finish. The saved connection is available immediately. Call `list_printers` to get its ID.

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

For Compose, copy `.env.example` to `.env`, set your volume paths and place `oauth.json` in the writable `CONFIG_DIR`. Set `FILES_DIR` to share a slicer output directory. Run `docker compose up -d --build`. The host binding defaults to `127.0.0.1:8000`. Set `MCP_BIND` and `MCP_PORT` to change it.

For Unraid, install the [container template](unraid/bambu-mcp.xml), select the HTTP port, and set the appdata and file directories. The template tracks `ghcr.io/karilaa-dev/bambu-mcp-docker:latest`.

See [operations](docs/operations.md) for settings, diagnostics, tests and image provenance.
