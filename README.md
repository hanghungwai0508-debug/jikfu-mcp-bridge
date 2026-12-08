# Jikfu MCP Bridge

A single-file, zero-dependency bridge that lets AI tools (Claude Desktop, Claude Code, Codex and other MCP clients) talk to **Jikfu for Mac 1.2.0 or later** (App Store name: QuipPop). Jikfu is a reply-card keyboard app for iPhone, iPad and Mac.

Jikfu 橋接檔：令 Claude Desktop／Claude Code／Codex 等 AI 工具連接 Mac 版 Jikfu 1.2.0 或以上。只得一個檔，冇第三方套件。

- Requires: Jikfu Mac 1.2.0+, Node.js 18+. Mac only.
- Setup guide (Traditional Chinese): https://www.henrychan0508.com/Jikfu/mcp.html
- Bridge version: 1.2.0 (30 tools)

## Setup

1. In Jikfu, open Settings and turn on "AI 工具" (MCP). It is off by default.
2. Download `jikfu-mcp-bridge.js` and put it somewhere fixed, for example `~/jikfu/`.
3. Add this to your AI tool's MCP config (for Claude Desktop: `claude_desktop_config.json`), with your own path:

```json
{
  "mcpServers": {
    "jikfu": {
      "command": "node",
      "args": ["/your/path/jikfu-mcp-bridge.js"]
    }
  }
}
```

4. Restart the AI tool. The first time it connects, Jikfu asks you to approve it. You can revoke access at any time in Jikfu settings. Jikfu must be running.

## Verify the download

```
shasum -a 256 jikfu-mcp-bridge.js
```

The result should match `jikfu-mcp-bridge.js.sha256` in this repo and the fingerprint on the setup page.

## What the AI can and cannot do

Cards you mark "private" are invisible to the AI: their text, images and Trash items are never exposed. Text recognised from images is never exposed either. Card text and images you expose are sent to the AI service you chose, under that service's own terms.

- **Read:** `list_scenarios`, `list_cards`, `search_cards`, `read_card`, `read_card_image` (picture of an image card, max 10 MB), `list_compose`, `list_modes`, `list_tags`, `list_trash`.
- **Add:** `add_cards` (text, link, colour and image cards; for images give `imagePath`, an absolute path to an image file on your Mac, max 10 MB), `create_scenario`, `create_mode`, `create_compose`. The free plan's 10-card limit still applies.
- **Change, confirmed once in Jikfu:** `rename_scenario`, `rename_mode`, `rename_tag`, `reorder_scenarios`, `move_mode`, `move_cards`, `restore_from_trash`, `set_favourite`, `set_pinned`, `add_tag`.
- **Change, confirmed twice in Jikfu:** `update_cards` (edit text/link/colour cards; image cards can be retitled, retagged and given a new picture), `update_compose`.
- **Delete, confirmed twice in Jikfu:** `move_to_trash`, `delete_scenario` (cards go to the 7-day Trash too), `delete_mode` (scenarios and cards are kept), `delete_tag` (cards are kept), `purge_trash` (**permanent, cannot be undone**; the dialog shows how many items).

## How it works

The bridge speaks MCP over stdio to your AI tool and talks to Jikfu over a local TCP connection on `127.0.0.1` (ports 47931–47935). It stores one approval token per AI tool in `~/.jikfu-mcp/tokens.json` (directory mode 0700, file mode 0600). The bridge itself makes no other network connections; for image cards it only reads the image files you point it to.

## Tests

```
node --test jikfu-mcp-bridge.test.js
```

## License

MIT. See `LICENSE`.
