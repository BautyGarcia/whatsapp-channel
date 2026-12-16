import path from 'node:path'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { installProcessDiagnostics, logSignalsAndPassThrough, processFacts, startClockWatch } from './diagnostics.js'
import { createLogger, safeName } from './log.js'
import { homeDir } from './paths.js'
import { createChannelServer } from './mcp.js'

const cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd()
const home = homeDir()
const logger = createLogger({
  home,
  component: 'mcp',
  file: `mcp-${safeName(path.basename(path.resolve(cwd)))}`,
  base: { project: path.basename(path.resolve(cwd)) },
})
installProcessDiagnostics(logger)
logSignalsAndPassThrough(logger)
logger.info('mcp_start', { cwd, claudeProjectDir: process.env.CLAUDE_PROJECT_DIR ?? null, logFile: logger.filePath(), ...processFacts() })
// stdin is the link to Claude Code: when it ends, this process is orphaned.
process.stdin.on('end', () => logger.warn('stdin_end', { note: 'Claude Code closed the pipe' }))
process.stdin.on('close', () => logger.warn('stdin_close'))

const server = createChannelServer({ cwd, home, logger })
startClockWatch(logger, { snapshot: () => server.diagnostics() })
await server.connect(new StdioServerTransport())
logger.info('mcp_connected_stdio')
await server.flushBacklog().catch((error: unknown) => {
  logger.error('initial_subscribe_failed', { error })
  console.error(`[whatsapp-channel] daemon: ${error instanceof Error ? error.message : String(error)}`)
})
