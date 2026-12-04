<img src="assets/icon.svg" width="64" height="64" alt="">

# Bambu Cloud MCP for Unraid

Connect ChatGPT to printers on your Bambu Cloud account. Unraid pulls one x86-64 image from GitHub Container Registry (GHCR). The OpenAI tunnel connects outbound over HTTPS, so you can keep the printer in cloud mode and leave inbound ports closed.

By default, ChatGPT can list printers and read status and firmware versions. Starting a sliced file already on the printer, listing the SD card and viewing a chamber snapshot are optional. Everyone with access to the plugin uses the same Bambu account.

## 1. Create an OpenAI tunnel and runtime key

1. Create or select a tunnel linked to your Platform organization and ChatGPT workspace, then copy its complete `tunnel_…` ID. Managing tunnels requires **Tunnels Read + Manage**. [Platform tunnel settings](https://platform.openai.com/settings/organization/tunnels)
2. Create a restricted runtime API key with **Tunnels Read + Use**. Save it for the hidden `bambu tunnel-key` prompt. The person selecting the tunnel in ChatGPT also needs **Tunnels Read + Use**. [Platform API keys](https://platform.openai.com/settings/organization/api-keys) · [Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

## 2. Download the Unraid template

Use the generated `my-bambu-mcp.xml`. Its Repository field already points to the tested image in GHCR.

* **Tagged release.** Download `my-bambu-mcp.xml` from the corresponding **GitHub Release**.
* **Manual publish run.** Download the `unraid-template` Actions artifact from the workflow run and unzip `my-bambu-mcp.xml`.

Every tested push to `main` publishes a commit-tagged image and template. Set the Unraid **Repository** tag to `:main` to follow the branch, or `:latest` to follow the highest stable release (for example, `v1.0.0`). Leave the generated tag in place to stay on that build.

To publish a build manually, open **Actions → Container → Run workflow**, select **Publish the tested image and Unraid template**, then run it. The workflow must be on the default branch for manual dispatch.

## 3. Install on Unraid

1. Public images pull anonymously. For a private package, run `docker login ghcr.io` in the Unraid terminal. Enter your GitHub username and a classic personal access token with `read:packages` and access to that package.
2. Copy the downloaded XML to Unraid. From the directory containing the file, prepare private appdata and install the user template.

   ```sh
   install -d -m 0700 -o 99 -g 100 /mnt/user/appdata/bambu-mcp
   mkdir -p /boot/config/plugins/dockerMan/templates-user
   cp my-bambu-mcp.xml /boot/config/plugins/dockerMan/templates-user/my-bambu-mcp.xml
   ```

3. **Create the container in the Unraid WebGUI.** Open **Docker → Add Container → Template** and select **bambu-mcp**. Paste your **OpenAI tunnel ID** (`CONTROL_PLANE_TUNNEL_ID`), leave **Enable start_print** as `false` unless you want write access, and click **Apply**. The template uses Docker’s `unless-stopped` restart policy.

## 4. First login and tunnel key

On first start the container waits for setup. Open **bambu-mcp → Console**. Use your Bambu Handy account for login and enter the OpenAI runtime key at the hidden prompt.

```sh
bambu login
bambu tunnel-key
bambu check
exit
```

Restart the container from the Unraid Docker tab. Protect the appdata directory and its backups. They contain your Bambu and tunnel credentials.

## 5. Verify and connect ChatGPT

1. After the first control-plane poll, run this in the Unraid host terminal.

   ```sh
   docker exec bambu-mcp bambu diagnose
   ```

   Confirm `ready: true`, `polling.status: "ok"`, and `mcp.details.child_state: "running"`.
2. In **ChatGPT web → Plugins → Add custom MCP server**, choose **Tunnel**, select the same tunnel ID, choose **No authentication**, review access and install the plugin. The runtime key authenticates the container to OpenAI. [ChatGPT custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server)
3. In a chat with the plugin enabled, ask it to **list my connected printers** and **get the status of one printer** to confirm end-to-end tool discovery and Bambu Cloud connectivity.

## More options

To enable printing, set **Enable start_print** to `true`, apply the template and refresh ChatGPT's tools. Confirm your workspace permits write actions. For optional SD listing or camera access, configure the printer's LAN address and WLAN code with `bambu lan`. [Printer setup, supported models and troubleshooting](docs/operations.md)

Keep one active container per tunnel ID. Reuse appdata when upgrading. The operations guide also covers local builds, Compose, secret rotation and the inherited Bambu code's licensing caveat for redistribution. [Operations and maintenance](docs/operations.md)
