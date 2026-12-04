import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { desktopNameFor, loadDesktopNames } from '../src/desktop-names.ts'
import { LidIndex } from '../src/lid-map.ts'

test('desktop address book name wins over the push name', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-desktop-'))
  const dir = path.join(root, 'Library', 'Group Containers', 'group.net.whatsapp.WhatsApp.shared')
  fs.mkdirSync(dir, { recursive: true })
  const contacts = new DatabaseSync(path.join(dir, 'ContactsV2.sqlite'))
  contacts.exec(`CREATE TABLE ZWAADDRESSBOOKCONTACT (ZFULLNAME TEXT, ZGIVENNAME TEXT, ZPHONENUMBER TEXT, ZWHATSAPPID TEXT, ZLID TEXT)`)
  contacts
    .prepare('INSERT INTO ZWAADDRESSBOOKCONTACT VALUES (?, ?, ?, ?, ?)')
    .run('Ana Pérez', 'Ana', '+5491100000001', '5491100000001@s.whatsapp.net', '111222333444555@lid')
  contacts.close()
  const chats = new DatabaseSync(path.join(dir, 'ChatStorage.sqlite'))
  chats.exec(`CREATE TABLE ZWAPROFILEPUSHNAME (ZJID TEXT, ZPUSHNAME TEXT)`)
  chats.exec(`CREATE TABLE ZWACHATSESSION (ZPARTNERNAME TEXT, ZCONTACTJID TEXT)`)
  chats.prepare('INSERT INTO ZWAPROFILEPUSHNAME VALUES (?, ?)').run('111222333444555@lid', 'Anita')
  chats.close()

  const book = loadDesktopNames(root)
  const auth = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-auth-'))
  fs.writeFileSync(path.join(auth, 'lid-mapping-5491100000001.json'), JSON.stringify('111222333444555'))
  fs.writeFileSync(path.join(auth, 'lid-mapping-111222333444555_reverse.json'), JSON.stringify('5491100000001'))
  const index = new LidIndex(auth)
  assert.equal(desktopNameFor('111222333444555@lid', index, book), 'Ana Pérez')
  assert.equal(desktopNameFor('5491100000001@s.whatsapp.net', index, book), 'Ana Pérez')
})
