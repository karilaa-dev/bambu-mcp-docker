# Bambu Lab MCP over HTTP

A single Docker container serves the original Bambu MCP app’s 31 tools at `/mcp` over Streamable HTTP. This includes printer management, status, print control, AMS, hardware, G-code, cloud, camera, signing and SD file transfers. The endpoint has no built-in authentication. Any client that can reach it can control the configured printers.

## Run with Docker

From this checkout:

```sh
docker build -t bambu-mcp:local .
docker run -d --name bambu-mcp --init \
  -p 127.0.0.1:8000:8000 \
  -v bambu-config:/config -v bambu-files:/files \
  bambu-mcp:local
```

In your MCP client, select **Streamable HTTP** and enter `http://127.0.0.1:8000/mcp`. Containers on the same Docker network can use `http://bambu-mcp:8000/mcp`.

For LAN printing and file transfers, call `add_printer` with a printer ID, name, IP, serial number, model and Access code. You can also configure LAN access from the container console:

```sh
docker exec -it bambu-mcp bambu lan YOUR_SERIAL 192.168.1.50 P1S
docker restart bambu-mcp
```

For cloud control, run `docker exec -it bambu-mcp bambu login` and restart the container. Call `list_printers` to find the printer ID.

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

For Compose, copy `.env.example` to `.env`, set `CONFIG_DIR` to a writable directory and optionally `FILES_DIR` to your sliced-file directory, then run `docker compose up -d --build`. The host binding defaults to `127.0.0.1:8000`. Set `MCP_BIND` and `MCP_PORT` to change it.

For Unraid, install the [container template](unraid/bambu-mcp.xml), select the HTTP port, and set the appdata, file directory and printer fields. When installing from this checkout before a published release, build locally and set **Repository** to `bambu-mcp:local`.

See [operations](docs/operations.md) for settings, diagnostics, tests and image provenance.
