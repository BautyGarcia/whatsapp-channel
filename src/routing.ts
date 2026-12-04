import type { ChatLink, ProjectConfig } from './config.js'
import { chatMatches, isGroupJid, mentionsSelf, senderAllowed } from './jid.js'
import type { InboundMessage, StoredMessage } from './types.js'

export type Routable = Pick<
  InboundMessage,
  'chatJid' | 'senderJid' | 'senderPn' | 'fromMe' | 'isGroup' | 'mentionedJids'
>

export type RouteDecision = {
  deliver: boolean
  reason: string
  link?: ChatLink
}

/**
 * Decide whether one project should receive this message as a channel event.
 * The chat must be linked. An empty `allow` means every sender in that linked
 * chat. Direct chats ignore `mentions` mode because the message is already
 * addressed to the account.
 */
export type SameChat = (left: string, right: string) => boolean

export function routeMessage(
  message: Routable,
  config: ProjectConfig,
  selfIds: string[],
  sameChat: SameChat = chatMatches,
): RouteDecision {
  if (message.fromMe) return { deliver: false, reason: 'from_me' }
  const alt = message.isGroup ? null : message.senderPn
  const link = findLink(config, message.chatJid, sameChat, alt)
  if (!link) return { deliver: false, reason: 'chat_not_linked' }
  if (!senderAllowed(link.allow, message.senderJid, message.senderPn)) {
    return { deliver: false, reason: 'sender_not_allowed', link }
  }
  const group = message.isGroup || isGroupJid(message.chatJid)
  if (group && link.mode === 'mentions' && !mentionsSelf(message.mentionedJids, selfIds)) {
    return { deliver: false, reason: 'not_mentioned', link }
  }
  return { deliver: true, reason: group && link.mode === 'mentions' ? 'mentioned' : 'linked', link }
}

export function findLink(
  config: ProjectConfig,
  chatJid: string,
  sameChat: SameChat = chatMatches,
  altJid?: string | null,
): ChatLink | undefined {
  return config.links.find(
    (link) => sameChat(link.chat, chatJid) || (altJid ? sameChat(link.chat, altJid) : false),
  )
}

export function messageIsRoutable(message: StoredMessage): Routable {
  return message
}