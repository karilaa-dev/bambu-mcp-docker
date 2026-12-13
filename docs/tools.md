# Printer tools

[Installation](../README.md) · [Operations](operations.md)

The connector advertises tool titles, input schemas and read/write hints through MCP `tools/list`. The active profile determines which tools are registered. Credentials and device addresses belong in setup. No tool accepts a printer IP, access code or broker choice.

Omit `printer` with a single printer. With several, use `get_status` with `{"view":"printers"}` and copy the `printer` ID. A serial number or `lan-SERIAL` also works. Only status queries accept `printer: "all"`. Each write targets one physical printer, except the advanced tool for explicitly selected jobs.

## Read-only profile

Every profile includes these four tools.

| Tool | Use |
| --- | --- |
| `get_status` | Check progress, remaining minutes, layers, temperatures, lights, AMS and current errors. Use `view` to narrow the result. |
| `get_camera_frame` | Return a live JPEG and ISO capture time. Use `fresh: true` for the next frame on the shared stream. |
| `list_files` | Browse a directory on the printer or under `/files`. Returns paths, type, size, modified time and pagination. |
| `inspect_file` | Get details for one file, inspect 3MF plates and filament, or display an image or saved thumbnail. |

### Status views

| `view` | Result |
| --- | --- |
| `summary` (default) | Compact print and hardware state |
| `printers` | Printer IDs, names, model hints, MQTT connection state and last connection error |
| `ams` | Units, humidity, temperatures, absolute tray numbers, filament colors, materials and external spools when reported |
| `errors` | Print error, failure reason and HMS codes |
| `firmware` | Device modules with hardware and software versions |
| `report` (advanced only) | Detailed MQTT report with recognized credentials and URL secrets removed |

Omitting `printer` requests all configured printers. For multiple devices, summary and detail queries return one result per printer. A failed query can coexist with successful results. `fresh: true` asks for a full report for telemetry views. Printer discovery uses the current connection state and firmware queries always ask the printer.

### Live camera or saved file

For a new photo use `get_camera_frame` with `{"fresh":true}`. Concurrent callers share one pending frame. The default can reuse a frame less than a second old. Each result includes `captured_at`. The camera closes automatically after inactivity.

For saved files, `source` defaults to `printer`. Use `"source":"shared"` to browse or inspect files in the connector’s `/files` folder. A relative shared path starts there. An absolute shared path starts with `/files/`. Printer paths start at the storage root. Copy an entry’s full `path` from `list_files` to avoid confusing two files with the same basename.

- `list_files` accepts a directory `path` and a case-insensitive `search` for part of the name. The default page has up to 100 entries. Use `limit` up to 250 and pass `next_offset` as the next `offset` until it is null.
- `inspect_file` defaults to 3MF metadata, a PNG/JPEG image or ordinary file details according to the extension. For a 3MF it lists each plate, sliced plate numbers, filament IDs and colors, object names, preview availability and G-code MD5 values when present.
- Set `view` to `info` to request file details without opening the archive. Set it to `preview` for a thumbnail and project details in one call. A one-based `plate` also requests its preview. The printer file is downloaded once even when requesting a thumbnail, metadata and `checksum: true` together. A checksum is a SHA-256 of the entire file.

```json
{"source":"printer","path":"/cache/bracket.3mf","view":"preview","plate":2,"checksum":true}
```

## Standard profile

The default profile adds ten tools.

| Tool | Use |
| --- | --- |
| `release_camera` | Close this printer’s shared stream for all callers of this connector, freeing the slot now. |
| `upload_file` | Copy a ChatGPT attachment or shared `.3mf`, `.gcode` or `.stl` to the printer. Uploading never starts a print. |
| `download_file` | Copy `remote_path` from the printer to `local_path` under `/files`. The result includes path, size and SHA-256. |
| `get_transfer` | Look up background progress by `transfer_id`. Omit the ID to see up to 20 recent jobs. |
| `manage_files` | Use `action` and `path` for `rename`, `delete`, `create_directory` or `remove_directory` on printer storage. Only rename takes `destination`. It must be unused. Only empty directories can be removed. |
| `start_print` | Start one sliced `.3mf` or `.gcode` on printer storage. Specify its full `file` path, and when needed `plate`, `ams_mapping` or `use_ams`. Optional flags include `bed_leveling` and `timelapse`. |
| `control_print` | Set `action` to `pause`, `resume` or `set_speed`. Speed requires either a `profile` of `silent`, `standard`, `sport` or `ludicrous`, or `percent` from 50 to 166. |
| `stop_print` | Permanently cancel the current job. Use pause for a temporary stop. |
| `set_light` | Set `mode` to `on` or `off`. The default `light` is `chamber_light`. Additional lights depend on the model. |
| `change_filament` | Use `action: "load"` with an absolute `tray` or `action: "unload"` with an optional `ams_id`. These operations can heat the nozzle. |

### Transfers

Provide exactly one of `local_path` or `file` for an upload. With an attachment, the client supplies the [OpenAI file parameter](https://developers.openai.com/apps-sdk/reference/#file-apis) and a temporary download URL. Supply `remote_path` if the client omits the filename. Otherwise the default destination is the original filename under `/`. If the client cannot attach a project, put it in the shared folder.

Uploads preserve the file extension, check the remote size and return a SHA-256. Use `verify: true` to read back and compare the entire upload. Transfers protect existing files by default. Intentional replacement requires `overwrite: true`. Printer replacements are staged and require firmware rename support. Downloads require an existing parent directory. For atomic creation without overwriting, the shared volume must support hard links.

For large files set `background: true` on uploads or downloads. Poll `get_transfer` with the returned `transfer_id`. Jobs progress from `queued` to `running`, then `completed` with a `result` or `failed` with an `error`. Byte counts apply to the current phase, including a separate verification phase. Wait for completion before starting a print or removing the source. Jobs do not survive a restart.

### Plate and filament selection

A bare filename is checked under `/` and `/cache`. Multiple matches require a full path. The connector reads the project to discover missing plate or filament information. Multiple sliced plates require a choice. Plate numbers start at 1. With both an explicit plate and an explicit mapping or `use_ams: false`, the connector checks the file size and trusts those selections. Check the plate with `inspect_file` first.

For `ams_mapping`, array positions are filament indexes. Tray numbers start at 0, with trays 4–7 in the second four-slot AMS. Use the absolute numbers from the AMS view. Use `-1` for an unused or external position, or `use_ams: false` for an external spool. If filament IDs and colors are available, automatic matching requests fresh telemetry and needs one unambiguous tray per color. Check material compatibility separately. Without metadata, the default mapping is `[0]`.

## Advanced profile

Advanced adds 21 tools, the `report` status view and extra print settings. These include a separate directory `path` for a bare filename, `bed_type`, `flow_cali`, `vibration_cali`, `layer_inspect` and `nozzle_offset_cali`. Availability depends on hardware, firmware and local permissions. Keep this profile limited to operators who need direct hardware control.

| Tool | Use |
| --- | --- |
| `start_prints` | Submit `jobs` with one explicitly named printer and file per job. Each physical printer may appear only once. Results are independent. |
| `skip_objects` | Exclude listed `object_ids` from a running multi-object print. |
| `set_print_option` | Change one supported firmware option. |
| `set_ai_detection` | Configure a detector and sensitivity. |
| `set_temperature` | Set the nozzle or bed target in °C. Zero turns off the heater. Connector limits are 300 °C for the nozzle and 120 °C for the bed. |
| `set_fan` | Set part, auxiliary or chamber fan speed as a percentage. |
| `set_nozzle` | Configure an installed nozzle. Dual extruders use an extruder number and firmware-specific `nozzle_id`. |
| `select_extruder` | Select the primary or secondary extruder. |
| `home_axes` | Home all axes. |
| `move_axis` | Jog one homed axis by a signed distance in millimeters, then restore absolute positioning. |
| `calibrate` | Run selected firmware calibration tests, such as bed leveling and vibration compensation. |
| `set_recording` | Configure camera recording during a print. |
| `set_timelapse` | Enable or disable timelapse. |
| `set_camera_resolution` | Select 720p or 1080p when supported. |
| `set_ams_filament` | Set a tray’s profile, RGB or RGBA color and temperature range. |
| `read_ams_rfid` | Request an RFID rescan for one tray. |
| `ams_control` | Respond to an AMS prompt. |
| `set_ams_options` | Configure startup and insertion scans and remaining filament estimation. |
| `set_ams_dryer` | Start drying, cool or stop a compatible unit. Drying requires material, temperature in °C and duration in hours. |
| `send_gcode` | Send G-code lines. The connector blocks M112, M500, M501, M502, M997 and M999. Other commands can still move or heat hardware. |
| `send_lan_command` | Send a firmware-specific MQTT command. Supply `section`, `command` and optionally `params_json` containing a JSON object. The connector supplies the topic and sequence ID. Use dedicated tools for print starts and G-code. |

The connector sends a control command once. Check the physical state and `get_status` before repeating an unconfirmed operation.
