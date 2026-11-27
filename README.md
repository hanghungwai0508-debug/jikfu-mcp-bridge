# Jikfu MCP Bridge

A single-file, zero-dependency bridge that lets AI tools (Claude Desktop, Claude Code, Codex and other MCP clients) talk to **Jikfu for Mac 1.2.0 or later** (App Store name: QuipPop). Jikfu is a reply-card keyboard app for iPhone, iPad and Mac.

Jikfu 橋接檔：令 Claude Desktop／Claude Code／Codex 等 AI 工具連接 Mac 版 Jikfu 1.2.0 或以上。只得一個檔，冇第三方套件。

- Requires: Jikfu Mac 1.2.0+, Node.js 18+. Mac only. Not available in mainland China for now.
- Setup guide (Traditional Chinese): https://www.henrychan0508.com/Jikfu/mcp.html
- Bridge version: 1.0.0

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

- Reads text, link and colour cards. Cards you mark "private" are invisible. Image cards and text recognised from images are never exposed.
- Can add cards, scenarios, modes, tags, favourites and pins. The free plan's 10-card limit still applies.
- Editing or deleting cards needs your confirmation twice inside Jikfu. Deleted cards go to the 7-day trash.
- Card text you expose is sent to the AI service you chose, under that service's own terms.

## How it works

The bridge speaks MCP over stdio to your AI tool and talks to Jikfu over a local TCP connection on `127.0.0.1` (ports 47931–47935). It stores one approval token per AI tool in `~/.jikfu-mcp/tokens.json` (directory mode 0700, file mode 0600). The bridge itself makes no other network connections.

## Tests

```
node --test jikfu-mcp-bridge.test.js
```

## License

MIT. See `LICENSE`.
