<img src="assets/icon.svg" width="64" height="64" alt="">

# Bambu Cloud MCP for Unraid

Connect ChatGPT to your Bambu Lab printers over Bambu Cloud, your local network, or both. Unraid pulls the public x86-64 image (`ghcr.io/karilaa-dev/bambu-mcp-docker:latest`) directly from GitHub Container Registry (GHCR). The OpenAI tunnel connects outbound over HTTPS, so you can keep the printer in cloud mode and leave inbound ports closed.

By default, ChatGPT can list printers and read status and firmware versions. Starting a sliced file already on the printer, listing the SD card and viewing a chamber snapshot are optional. Everyone with access to the plugin shares the configured Bambu account and any saved local printer credentials.

## 1. Create an OpenAI tunnel and runtime key

1. Create or select a tunnel linked to your Platform organization and ChatGPT workspace, then copy its complete `tunnel_…` ID. Managing tunnels requires **Tunnels Read + Manage**. [Platform tunnel settings](https://platform.openai.com/settings/organization/tunnels)
2. Create a restricted runtime API key with **Tunnels Read + Use**. The person selecting the tunnel in ChatGPT also needs **Tunnels Read + Use**. [Platform API keys](https://platform.openai.com/settings/organization/api-keys) · [Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

## 2. Install or update on Unraid

### First install

In the Unraid terminal, fetch the template without overwriting an existing user template:

```sh
mkdir -p /boot/config/plugins/dockerMan/templates-user
if [ ! -e /boot/config/plugins/dockerMan/templates-user/my-bambu-mcp.xml ]; then
  curl -fsSL https://raw.githubusercontent.com/karilaa-dev/bambu-mcp-docker/main/unraid/bambu-mcp.xml \
    -o /boot/config/plugins/dockerMan/templates-user/my-bambu-mcp.xml
fi
```

Then open **Docker → Add Container → Template**, select **bambu-mcp**, and configure:

* **OpenAI tunnel ID** (`CONTROL_PLANE_TUNNEL_ID`): paste your `tunnel_…` ID.
* **OpenAI runtime API key** (`CONTROL_PLANE_API_KEY`, optional, masked): paste your restricted **Tunnels Read + Use** key. When set, it takes precedence over `bambu tunnel-key`, and can be read from the container environment and Unraid's saved template. Alternatively, leave it blank and run `bambu tunnel-key` in Console.
* **Enable start_print** (`ENABLE_START_PRINT`): leave as `false` unless you want write access.

Click **Apply**. The template pulls `ghcr.io/karilaa-dev/bambu-mcp-docker:latest` publicly and uses Docker’s `unless-stopped` restart policy.

### Existing installation

Keep your existing `/boot/config/plugins/dockerMan/templates-user/my-bambu-mcp.xml` instead of overwriting it. In Unraid **Docker**, open **Edit** on `bambu-mcp`, set **Repository** to `ghcr.io/karilaa-dev/bambu-mcp-docker:latest`, and click **Apply**. If your older template does not include the runtime key variable, either add a **Variable** for `CONTROL_PLANE_API_KEY` manually (masked) or continue using `bambu tunnel-key`.

## 3. Sign in to Bambu or configure LAN

On first start, the container waits for setup until an OpenAI runtime key (from the template or `bambu tunnel-key`) and at least one Bambu route are configured. For the default hybrid setup (or cloud-only access), keep the printer in normal cloud mode, open **bambu-mcp → Console**, and sign in with your Bambu Handy account:

```sh
bambu login
bambu check
exit
```

To add LAN features or run LAN-only without `bambu login`, configure the printer with `bambu lan` (see [Cloud and local routes](#cloud-and-local-routes)); the OpenAI tunnel and runtime key are still required. If you left **OpenAI runtime API key** blank, run `bambu tunnel-key` before `bambu check` to enter the restricted key at a hidden prompt.

After `bambu check` passes on first setup, restart `bambu-mcp` from the Unraid **Docker** tab so the tunnel runtime starts. Protect the appdata directory, its backups, and (if you set the runtime key in the template) the saved Unraid template—they contain your credentials.

### Find your Bambu account ID

If `bambu login` asks for your account ID, open **Bambu Studio** on a computer signed in to the same Bambu account. Choose **Help → Show Configuration Folder**, then open `user`. At the Unraid console prompt, enter the numeric folder name. For example, if the folder is `user/12345678`, enter `12345678`.

You can also open the folder directly. For beta builds or custom locations, use the Help menu.

| Platform | Default folder |
| --- | --- |
| Windows (press **Win+R**) | `%APPDATA%\BambuStudio\user\` |
| macOS (in Finder, press **Shift+Command+G**) | `~/Library/Application Support/BambuStudio/user/` |
| Linux (native or AppImage) | `~/.config/BambuStudio/user/`, or `$XDG_CONFIG_HOME/BambuStudio/user/` if set |
| Linux (Flatpak, from the host file manager) | `~/.var/app/com.bambulab.BambuStudio/config/BambuStudio/user/` |

If several numeric folders appear, open `BambuStudio.conf` in the configuration folder and look for `preset_folder`. When set, its numeric value identifies the signed-in account’s folder. Leave the console prompt blank to cancel if you cannot confirm the ID.

## 4. Verify and connect ChatGPT

1. After restarting, check tunnel readiness from the Unraid host terminal.

   ```sh
   docker exec bambu-mcp bambu diagnose
   ```

   After the first successful poll, look for `ready: true`, `polling.status: "ok"`, and `mcp.details.child_state: "running"`. In the container console, `bambu status` shows the same report.
2. In **ChatGPT web → Plugins → Add custom MCP server**, choose **Tunnel**, select the same tunnel ID, choose **No authentication**, review access and install the plugin. The runtime key authenticates the container to OpenAI. [ChatGPT custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server)
3. Verify printer access in a chat with the plugin enabled. Ask ChatGPT to list your printers (`list_printers`) and read the current temperatures on one printer (`get_status`).

### If login succeeds but printer discovery returns HTTP 403

Keep your saved login. Update the container image, then open **Docker → bambu-mcp → Edit**. Enter the serial from your printer’s label in **Cloud printer serial** (`BAMBU_PRINTER_SERIAL`). On an existing template, add it as a **Variable** if the field is missing.

If you enabled `start_print`, also set **Cloud printer model** (`BAMBU_PRINTER_MODEL`) to the actual model, such as `H2D` or `P1S`. Click **Apply**. The container uses your saved Bambu account to connect to that one printer over cloud MQTT. Leave the serial blank to discover all account printers automatically.

## Cloud and local routes

Hybrid mode is automatic. Keep the printer in normal cloud mode and keep your existing Bambu login. In **bambu-mcp → Console**, add the same printer by serial and LAN IP, then enter its WLAN access code when prompted.

```sh
bambu lan YOUR_SERIAL 192.168.1.50 P1S
```

Restart the container and refresh the tools in ChatGPT. Existing cloud and LAN settings carry over on update. You can also use either connection on its own.

`list_printers` shows each printer once, including locally configured printers whose MQTT connection is down.

| Field | Meaning |
| --- | --- |
| `id` | Stable `printer-SERIAL` ID for `get_status`, `get_version`, opt-in `start_print`, `list_files`, and `get_camera_frame` |
| `connected` | Whether an MQTT route is currently connected |
| `transport` | Selected MQTT route (`cloud`, `lan`, or `null` when disconnected) |
| `lan_configured` | Whether an IP and WLAN access code are saved |

Status, firmware, and print requests use cloud MQTT when connected. Otherwise they use connected LAN MQTT. The server sends a print once, even if its acknowledgment times out. LAN printing requires a model from `bambu lan SERIAL IPV4 MODEL` (or matching `BAMBU_PRINTER_SERIAL`/`BAMBU_PRINTER_MODEL`); the model is optional for reads.

Existing `cloud-SERIAL` and `lan-SERIAL` IDs are still accepted as explicit MQTT route overrides. File browsing (`list_files`) and supported chamber camera snapshots (`get_camera_frame`) always use the configured LAN address. Which local services and commands work alongside cloud mode depends on the printer and firmware.

## More options

To enable printing, set **Enable start_print** to `true`, apply the template and refresh ChatGPT's tools. Confirm your workspace permits write actions. [Printer setup, supported models and troubleshooting](docs/operations.md)

Keep one active container per tunnel ID. Reuse appdata when upgrading. The operations guide also covers local builds, Compose, secret rotation and the inherited Bambu code's licensing caveat for redistribution. [Operations and maintenance](docs/operations.md)
