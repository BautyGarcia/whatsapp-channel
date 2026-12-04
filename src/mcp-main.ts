import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { homeDir } from './paths.js'
import { createChannelServer } from './mcp.js'

const cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd()
const home = homeDir()
const server = createChannelServer({ cwd, home })
await server.connect(new StdioServerTransport())
await server.flushBacklog().catch((error: unknown) => {
  console.error(`[whatsapp-channel] daemon: ${error instanceof Error ? error.message : String(error)}`)
})