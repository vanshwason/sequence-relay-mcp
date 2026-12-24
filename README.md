<div align="center">

<img src="docs/assets/hero.svg" width="100%" alt="Describe the cut. Watch it happen. A typed request becomes four tool calls: razor, remove_clips, add_transition, export_sequence.">

# Sequence Relay

**MCP server and panel for Adobe Premiere Pro.**<br>
Let Claude or any other AI assistant edit video in the Premiere Pro on your own computer.<br>
56 checked tools, every edit undoable, nothing sent anywhere.

![Windows and macOS](https://img.shields.io/badge/Windows%20%7C%20macOS-171c36?style=flat-square)
![Node 18+](https://img.shields.io/badge/Node-18%2B-171c36?style=flat-square)
![No dependencies](https://img.shields.io/badge/dependencies-0-171c36?style=flat-square)
![MIT licence](https://img.shields.io/badge/licence-MIT-171c36?style=flat-square)

[Quick start](#quick-start) · [Tools](#tools) · [How it works](#how-it-works) · [Safety](#safety)

</div>

> [!NOTE]
> Independent project. Not made, endorsed or supported by Adobe or Anthropic. See [Trademarks](#trademarks).

## Quick start

You need [Node.js](https://nodejs.org) 18 or later, Adobe Premiere Pro 25.6 or later (tested on 26.x), and any assistant that speaks the [Model Context Protocol](https://modelcontextprotocol.io), such as Claude Code or Claude Desktop.

```bash
git clone https://github.com/vanshwason/sequence-relay-mcp
cd sequence-relay-mcp
node setup.mjs    # makes this computer's own secrets and installs the panel (no admin rights)
node test.mjs     # optional self-check, no Premiere Pro needed
```

Then add the server to your assistant. With Claude Code:

```bash
claude mcp add --scope user sequence-relay -- node /full/path/to/sequence-relay-mcp/server.mjs
```

<details>
<summary>Any other MCP client</summary>

```json
{
  "mcpServers": {
    "sequence-relay": { "command": "node", "args": ["/full/path/to/sequence-relay-mcp/server.mjs"] }
  }
}
```

</details>

Restart Premiere Pro once so it loads the panel, then ask for something:

> Import everything in `C:\Footage\trip`, lay the clips out in order on a new sequence, add a cross dissolve between them and export an MP4.

If Premiere Pro is closed, the first tool call starts it.

## Tools

| Group | Tools |
|---|---|
| **Look** | `premiere_status` `premiere_capabilities` `list_sequences` `list_project_items` `item_info` `get_timeline` `get_selection` `list_markers` `get_sequence_settings` `list_effects` `get_clip_effects` |
| **Project** | `create_project` `open_project` `save_project` `import_files` `import_folder` `create_bin` `move_items` `rename_item` `set_label` `delete_items` `create_subclip` `create_matte` `relink_media` |
| **Sequences** | `create_sequence` `open_sequence` `duplicate_sequence` `create_subsequence` `set_playhead` `set_in_out` `set_work_area` |
| **Timeline** | `add_clip` `edit_clip` `copy_clip` `remove_clips` `razor` `set_speed` `set_track` `detect_scene_edits` |
| **Effects** | `apply_effect` `remove_effect` `set_effect_param` (give `at` to keyframe) `remove_keyframes` `add_transition` `remove_transition` |
| **Titles** | `add_text` `add_mogrt` |
| **Markers** | `add_marker` `edit_marker` `remove_marker` |
| **Speech to text** | `transcribe` `get_transcript` |
| **Export** | `export_sequence` `export_frame` `export_interchange` (FCP XML, OTIO, AAF) |
| **Quit** | `quit_premiere` |

Clips are named by track and position, like `V1:2`. Read `get_timeline` first; positions change after each edit.

## How it works

<img src="docs/assets/flow.svg" width="100%" alt="AI assistant, then server.mjs over stdio, then the Sequence Relay panel over HTTP on 127.0.0.1, then Premiere Pro through its UXP API">

- **`server.mjs`** is the MCP server: one file, no dependencies. It checks every input before anything reaches Premiere Pro.
- **`plugin/`** is a small UXP panel that shows up in Premiere Pro as **Sequence Relay**. It loads when Premiere Pro starts, asks the server for work, and runs only the fixed operations written in `plugin/main.js`.
- The two talk over `127.0.0.1:47613`, and only while a tool is in use. The port closes after 5 minutes without one.

## Safety

- **No script execution.** There is no "run this code" tool and no `eval`.
- **Your files stay yours.** Full local paths only, and an export never overwrites an existing file. `delete_items` removes items from the project, never files from disk.
- **Local only.** No telemetry, no update checks, no cloud. The panel contacts `127.0.0.1` and nothing else.
- **Two secrets.** The panel and the server each prove themselves with a random token made by `setup.mjs`, so a web page or another program cannot drive Premiere Pro.
- **Undoable.** Edits are undo steps in Premiere Pro, named `MCP: ...`.
- **Honest about gaps.** A feature your Premiere Pro build doesn't offer to plug-ins is reported as "not available"; `premiere_capabilities` lists what yours has.

<details>
<summary>Good to know</summary>

- **macOS:** the same files and steps work on a Mac (paths like `/Users/you/Movies/a.mp4`). The Mac code paths were checked on Windows with macOS simulated and have not yet been run on a real Mac. Reports are welcome.
- **Tested on Windows with Premiere Pro 26.3 and 26.5:** project, import, sequence, timeline edits, razor, transitions, effects and keyframes, markers, frame and H.264 export, XML and OTIO.
- **Not offered to plug-ins by the tested builds:** `set_speed`, `transcribe`, `create_matte`, `set_work_area`, track locking, and the words of a title (`add_text` places the title; type its text in Premiere Pro). `detect_scene_edits` ran but added no cuts.
- **Linked audio:** `edit_clip` and `copy_clip` change only the clip you name, so edit the audio clip as well.
- **Closing:** `quit_premiere` asks Premiere Pro to close the normal way and never forces it. With unsaved work Premiere Pro asks to save and stays open. On one test PC, Premiere Pro 26.5 did not exit when asked, even with no project open; the cause is not known yet.
- **Where the panel goes:** `setup.mjs` copies it to `Adobe/UXP/Plugins/External` in your user profile (`%APPDATA%` on Windows, `~/Library/Application Support` on a Mac). Premiere Pro loads that folder at startup, although Adobe doesn't document it. If the panel isn't listed under **Window > UXP Plugins**, double-click `dist/sequence-relay.ccx` to install it through the Creative Cloud app instead.
- **Why the manifest says `"domains": "all"`:** UXP rejects an IP address with a port in that list. The address is hard-coded in `plugin/main.js` instead.
- **Without a chat:** `node call.mjs '[{"tool":"premiere_status"}]'` runs tools from a terminal.
- **Over SSH to a Windows PC:** the server starts and closes Premiere Pro in the signed-in desktop through a one-off scheduled task, which it deletes right away.
- **Keep Premiere Pro open:** if the server started it, it asks it to close after 5 idle minutes. Set `SEQUENCE_RELAY_NO_AUTO_QUIT=1` to stop that.
- **Remove:** delete the `local.sequence-relay_*` folder from the plugins folder above, then `claude mcp remove sequence-relay -s user`.

</details>

For Adobe Photoshop, see the sister project [Layer Relay](https://github.com/vanshwason/layer-relay-mcp).

## Trademarks

Adobe and Adobe Premiere are either registered trademarks or trademarks of Adobe in the United States and/or other countries. Claude and Anthropic are trademarks of Anthropic, PBC. All other names belong to their owners.

Sequence Relay is an independent project. It is not affiliated with, endorsed by or sponsored by Adobe or Anthropic, and it contains none of their code, logos or artwork. Their names appear here only to say what it works with. You need your own licensed copy of Adobe Premiere Pro.

## Licence

[MIT](LICENSE)
