# Bambu Cloud MCP for Unraid

Connect ChatGPT to your Bambu Lab printers from Unraid using the official [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels). Everything runs in a single lightweight container with **no open inbound ports**—the tunnel connects outbound over HTTPS while keeping your printer in normal cloud mode.

### What ChatGPT can do

* **Always enabled (read-only):** List your printers (`list_printers`), check temperatures/progress/AMS status (`get_status`), and read firmware versions (`get_version`).
* **With LAN configured (optional):** Browse files on the printer's SD card (`list_files`), grab a chamber camera snapshot (`get_camera_frame` — supports both RTSPS models like X1/X2D/H2D/P2S and port 6000 models like A1/P1S), and fall back to local MQTT if Bambu Cloud is unreachable.
* **With printing enabled (opt-in):** Start a sliced `.3mf` or `.gcode` file already on the printer (`start_print`).
* **With SD upload enabled (opt-in, needs LAN):** Copy a sliced `.gcode` or `.gcode.3mf` from ChatGPT to the printer's storage in verified chunks (`begin_sd_upload` → `append_sd_upload` → `commit_sd_upload`). Never overwrites a file and never starts a print. See [docs/operations.md](docs/operations.md#upload-a-sliced-file-to-printer-storage-enable_sd_upload).

> **Access note:** Everyone with access to your ChatGPT plugin shares the configured Bambu account and local printer credentials. Protect your Unraid appdata folder and its backups.

---

## Quick Start on Unraid

### 1. Create an OpenAI tunnel and runtime key

1. Open [Platform tunnel settings](https://platform.openai.com/settings/organization/tunnels), create a tunnel linked to your ChatGPT workspace (requires **Tunnels Read + Manage**), and copy the full `tunnel_…` ID.
2. Open [Platform API keys](https://platform.openai.com/settings/organization/api-keys) and create a restricted key with **Tunnels Read + Use** permission.

### 2. Download the Unraid template

In the Unraid terminal, save the template to Unraid's templates folder:

```sh
mkdir -p /boot/config/plugins/dockerMan/templates
curl -fsSL https://raw.githubusercontent.com/karilaa-dev/bambu-mcp-docker/main/unraid/bambu-mcp.xml \
  -o /boot/config/plugins/dockerMan/templates/bambu-mcp.xml
```

### 3. Configure and start the container

Open **Docker → Add Container → Template**, pick **bambu-mcp**, and fill in the fields for the mode you want:

| Field | Env var | Required | Notes |
| --- | --- | --- | --- |
| **OpenAI tunnel ID** | `CONTROL_PLANE_TUNNEL_ID` | Yes | Full `tunnel_…` ID from Step 1. |
| **OpenAI runtime API key** | `CONTROL_PLANE_API_KEY` | Optional | Paste your **Tunnels Read + Use** key here, or leave blank and run `bambu tunnel-key` in Console to keep it out of Unraid's template XML. |
| **Enable start_print** | `ENABLE_START_PRINT` | Yes | Leave `false` for read-only access, or set `true` to allow starting files already on the SD card. |
| **Enable SD upload** | `ENABLE_SD_UPLOAD` | Optional | Default `false`. Set `true` to allow uploading sliced files to the printer over LAN FTPS. Requires **Printer LAN IP** and **Printer Access code**. |
| **Printer serial** | `BAMBU_PRINTER_SERIAL` | Optional | Serial from your printer's label. Needed for LAN setup via template, or if Bambu Cloud printer discovery returns HTTP 403. |
| **Printer model** | `BAMBU_PRINTER_MODEL` | Optional | e.g. `P1S`, `A1`, `H2D`. Required if **Enable start_print** is `true` with a serial or LAN mode. |
| **Printer LAN IP** | `BAMBU_LAN_IP` | Optional | Printer's local IPv4 address (e.g. `192.168.1.50`). Enables local MQTT, SD card browsing, and supported camera snapshots. |
| **Printer Access code** | `BAMBU_LAN_ACCESS_CODE` | Optional | 8-character **Access code** from the printer's network settings (required when **Printer LAN IP** is set). |

Click **Apply**. Unraid pulls `ghcr.io/karilaa-dev/bambu-mcp-docker:latest` automatically.

### 4. Finish printer sign-in

* **LAN-only mode:** If you filled in **Printer serial**, **Printer LAN IP**, **Printer Access code**, and **OpenAI runtime API key** in the template, you're already done—skip to Step 5.
* **Cloud or Hybrid mode (Cloud + LAN):** Keep your printer in normal cloud mode, open **bambu-mcp → Console** in Unraid, and sign in with your Bambu Handy account:

  ```sh
  bambu login
  bambu check
  exit
  ```

  *(If you left **OpenAI runtime API key** blank in the template, run `bambu tunnel-key` before `bambu check`. Hidden prompts display `*` as you type.)*

  After `bambu check` reports `Local configuration present.`, **restart `bambu-mcp`** from the Unraid **Docker** tab so the tunnel starts.

<details>
<summary><strong>Need your Bambu account ID during login?</strong></summary>

If `bambu login` asks for your numeric account ID, open **Bambu Studio** on a computer signed in to the same Bambu account, choose **Help → Show Configuration Folder**, open `user/`, and enter the numeric folder name (for example `12345678` for `user/12345678`).

| Platform | Default folder |
| --- | --- |
| Windows (**Win+R**) | `%APPDATA%\BambuStudio\user\` |
| macOS (**Shift+Command+G** in Finder) | `~/Library/Application Support/BambuStudio/user/` |
| Linux (native / AppImage) | `~/.config/BambuStudio/user/` (or `$XDG_CONFIG_HOME/BambuStudio/user/`) |
| Linux (Flatpak) | `~/.var/app/com.bambulab.BambuStudio/config/BambuStudio/user/` |

If multiple numeric folders exist, open `BambuStudio.conf` in the configuration folder and check `preset_folder`. Leave the prompt blank to cancel without changing saved credentials.

</details>

### 5. Verify and connect ChatGPT

1. From the Unraid terminal, confirm the tunnel is healthy:

   ```sh
   docker exec bambu-mcp bambu diagnose
   ```

   After the first poll completes, look for `"ready": true`, `"polling": { "status": "ok" }`, and `"child_state": "running"`.

2. In ChatGPT on the web, open [ChatGPT Plugins](https://chatgpt.com/plugins) (or **Settings → Apps & Connectors**), click **+ → Add custom MCP server**, and configure:
   * **Connection:** **Tunnel** → select your tunnel
   * **Authentication:** **No authentication** *(your OpenAI runtime key and Bambu credentials stay on Unraid)*
   * Review the prompt, create the plugin, and click **Install**. [Official custom MCP guide](https://developers.openai.com/api/docs/guides/custom-mcp-server)

3. Start a new chat, mention your new plugin with `@`, and try:

   > List my printers and check the current nozzle temperature.

   If you configured LAN settings, you can also ask:

   > List the files on my printer's SD card.

---

## How Cloud + LAN (Hybrid) Mode Works

When both Bambu Cloud (`bambu login`) and LAN settings (**Printer LAN IP** + **Printer Access code**) are configured for a printer, hybrid mode works automatically:

* Each physical printer appears **once** in `list_printers` with a stable ID (`printer-SERIAL`).
* Status, firmware, and print commands prefer **Cloud MQTT** when connected and automatically fall back to **LAN MQTT** if cloud is unavailable.
* SD card browsing (`list_files`) and chamber camera snapshots (`get_camera_frame`, requires **LAN Mode Liveview** enabled on the printer) always use the configured local IP directly.
* Have multiple LAN printers, or prefer keeping the Access code out of the Unraid template? You can still add printers interactively in Console with `bambu lan YOUR_SERIAL 192.168.1.50 P1S`.

| `list_printers` field | Meaning |
| --- | --- |
| `id` | Stable `printer-SERIAL` ID used by all tools |
| `connected` | Whether an MQTT route (cloud or LAN) is connected |
| `transport` | Active MQTT route: `cloud`, `lan`, or `null` |
| `lan_configured` | Whether a LAN IP and Access code are configured |

### Common quick fixes

* **Login works, but printer discovery returns HTTP 403:** Open **Docker → bambu-mcp → Edit**, enter your printer's serial in **Printer serial** (`BAMBU_PRINTER_SERIAL`) (plus **Printer model** if `start_print` is enabled), and click **Apply**.
* **Enabling SD upload later:** Set **Enable SD upload** to `true`, click **Apply**, and refresh the plugin's tools in ChatGPT. Older templates don't have this field. Use **Add another Path, Port, Variable…** with key `ENABLE_SD_UPLOAD` and value `true`, or download the template again.
* **Enabling `start_print` later:** Set **Enable start_print** to `true` in the template, click **Apply**, and refresh the plugin's tools in ChatGPT. Make sure your ChatGPT workspace plan permits write actions.

---

## More Documentation

See [docs/operations.md](docs/operations.md) for Docker Compose, plain Docker, local builds, external secret files, key rotation, multi-printer LAN setup, troubleshooting, and licensing details.
