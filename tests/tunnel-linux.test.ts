import assert from 'node:assert/strict'
import test from 'node:test'
import { systemdUserUnit, systemdUserUnitPath, tunnelArgs } from '../src/remote.ts'

test('the Linux tunnel unit restarts ssh and keeps the forwarding options', () => {
  const unit = systemdUserUnit('/usr/bin/ssh', tunnelArgs('me@server', '/home/me/.claude-whatsapp/remote.sock', '/srv/whatsapp-channel/state/daemon.sock'), '/home/me/.claude-whatsapp/logs/tunnel.log')
  assert.match(unit, /Restart=always/)
  assert.match(unit, /"ExitOnForwardFailure=yes"/)
  assert.match(unit, /"\/home\/me\/\.claude-whatsapp\/remote\.sock:\/srv\/whatsapp-channel\/state\/daemon\.sock"/)
  assert.match(unit, /WantedBy=default\.target/)
  assert.ok(systemdUserUnitPath('/home/me').endsWith('/systemd/user/whatsapp-channel-tunnel.service'))
})
