import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState
} from '@whiskeysockets/baileys'
import { readFile, rename, writeFile } from 'node:fs/promises'
import Pino from 'pino'
import qrcode from 'qrcode-terminal'

const PARTICIPANT_COMMANDS = new Set(['!участники', '!пользователи', '!люди'])
const WHO_COMMAND = '!кто'
const SHIP_COMMAND = '!шипперить'
const PING_COMMAND = '!пинг'
const UNBAN_COMMANDS = new Set(['!анбан', '!разбан', '!унбан'])
const MODERATION_COMMANDS = new Set(['!кик', '!бан', '!мут', '!варн', '!добавить', '!назначить', '!снять', ...UNBAN_COMMANDS])
const AUTH_DIR = 'auth_info'
const STATE_FILE = 'moderation_state.json'
const MAX_MESSAGE_LENGTH = 3500
const WARN_LIMIT = 3
const MAX_TIMED_PING_SECONDS = 60 * 60
const SHIP_QUOTES = [
  'У них вечная любовь, тут даже рандомайзер не спорит.',
  'Судьба сказала: вот эти двое.',
  'Их история начинается прямо сейчас.',
  'Это не совпадение, это канон.',
  'Любовь крепкая, как сохранённая сессия.',
  'Вселенная тихо хлопает в ладоши.',
  'Шип засчитан. Возражения не принимаются.',
  'Они созданы друг для друга, минимум на сегодня.'
]

const logger = Pino({ level: process.env.LOG_LEVEL || 'silent' })
const knownNames = new Map()
let moderationState = { groups: {} }

async function loadModerationState() {
  try {
    const rawState = await readFile(STATE_FILE, 'utf8')
    const trimmedState = rawState.trim()

    if (!trimmedState) {
      return { groups: {} }
    }

    const state = JSON.parse(trimmedState)

    return {
      groups: state.groups || {}
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { groups: {} }
    }

    if (error instanceof SyntaxError) {
      console.warn(`${STATE_FILE} повреждён или пустой. Запускаюсь с чистым состоянием.`)
      return { groups: {} }
    }

    throw error
  }
}

async function saveModerationState() {
  const tempFile = `${STATE_FILE}.tmp`

  await writeFile(tempFile, JSON.stringify(moderationState, null, 2), 'utf8')
  await rename(tempFile, STATE_FILE)
}

function getGroupState(chatId, create = true) {
  if (!moderationState.groups[chatId] && create) {
    moderationState.groups[chatId] = {
      bans: {},
      mutes: {},
      warns: {}
    }
  }

  const groupState = moderationState.groups[chatId]

  if (groupState) {
    groupState.bans ||= {}
    groupState.mutes ||= {}
    groupState.warns ||= {}
  }

  return groupState
}

async function pruneExpiredGroupState(chatId) {
  const groupState = getGroupState(chatId, false)

  if (!groupState) {
    return
  }

  const now = Date.now()
  let changed = false

  for (const bucket of ['bans', 'mutes']) {
    for (const [jid, record] of Object.entries(groupState[bucket] || {})) {
      if (record.until <= now) {
        delete groupState[bucket][jid]
        changed = true
      }
    }
  }

  if (changed) {
    await saveModerationState()
  }
}

function getPlainText(message) {
  const content = unwrapMessage(message)

  return (
    content?.conversation ||
    content?.extendedTextMessage?.text ||
    content?.imageMessage?.caption ||
    content?.videoMessage?.caption ||
    content?.documentMessage?.caption ||
    ''
  )
}

function unwrapMessage(message) {
  let content = message

  while (content) {
    if (content.ephemeralMessage?.message) {
      content = content.ephemeralMessage.message
      continue
    }

    if (content.viewOnceMessage?.message) {
      content = content.viewOnceMessage.message
      continue
    }

    if (content.viewOnceMessageV2?.message) {
      content = content.viewOnceMessageV2.message
      continue
    }

    if (content.documentWithCaptionMessage?.message) {
      content = content.documentWithCaptionMessage.message
      continue
    }

    return content
  }

  return {}
}

function normalizeCommand(text) {
  return text.trim().split(/\s+/)[0]?.toLowerCase() || ''
}

function getCommandArgument(text) {
  return text.trim().split(/\s+/).slice(1).join(' ').trim()
}

function getMessageContextInfo(message) {
  const content = unwrapMessage(message.message)

  return (
    content?.extendedTextMessage?.contextInfo ||
    content?.imageMessage?.contextInfo ||
    content?.videoMessage?.contextInfo ||
    content?.documentMessage?.contextInfo ||
    {}
  )
}

function parseDurationToken(token) {
  const match = token.toLowerCase().match(/^(\d+)(с|сек|секунда|секунды|секунд|м|мин|минута|минуты|минут|ч|час|часа|часов|h|д|d)$/u)

  if (!match) {
    return null
  }

  const value = Number(match[1])
  const unit = match[2]
  const multipliers = {
    с: 1000,
    сек: 1000,
    секунда: 1000,
    секунды: 1000,
    секунд: 1000,
    м: 60 * 1000,
    мин: 60 * 1000,
    минута: 60 * 1000,
    минуты: 60 * 1000,
    минут: 60 * 1000,
    ч: 60 * 60 * 1000,
    час: 60 * 60 * 1000,
    часа: 60 * 60 * 1000,
    часов: 60 * 60 * 1000,
    h: 60 * 60 * 1000,
    д: 24 * 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000
  }
  const labels = {
    с: 'с',
    сек: 'с',
    секунда: 'с',
    секунды: 'с',
    секунд: 'с',
    м: 'м',
    мин: 'м',
    минута: 'м',
    минуты: 'м',
    минут: 'м',
    ч: 'ч',
    час: 'ч',
    часа: 'ч',
    часов: 'ч',
    h: 'ч',
    д: 'д',
    d: 'д'
  }

  if (!Number.isSafeInteger(value) || value <= 0) {
    return null
  }

  return {
    label: `${value}${labels[unit]}`,
    ms: value * multipliers[unit]
  }
}

function parseDurationFromArgs(args) {
  return args.split(/\s+/).map(parseDurationToken).find(Boolean) || null
}

function parseCompactDuration(args) {
  return parseDurationToken(args.trim().replace(/\s+/g, '')) || null
}

function parseTimedPingDuration(args) {
  const duration = parseCompactDuration(args)

  if (!duration) {
    return null
  }

  const seconds = Math.ceil(duration.ms / 1000)

  if (seconds <= 0 || seconds > MAX_TIMED_PING_SECONDS) {
    return {
      ...duration,
      error: `Максимальная длительность пинг-теста: ${MAX_TIMED_PING_SECONDS / 60} минут.`
    }
  }

  return {
    ...duration,
    seconds
  }
}

function formatUntil(timestamp) {
  return new Date(timestamp).toLocaleString('ru-RU')
}

function extractPhoneNumber(text) {
  const match = text.match(/\+?\d[\d\s().-]{6,}\d/u)

  if (!match) {
    return null
  }

  let digits = match[0].replace(/\D/g, '')

  if (digits.length < 7) {
    return null
  }

  if (digits.startsWith('00') && digits.length > 8) {
    digits = digits.slice(2)
  }

  if (digits.length === 11 && digits.startsWith('8')) {
    return `7${digits.slice(1)}`
  }

  return digits
}

function normalizeUsername(username) {
  return username.replace(/^@/, '').trim().toLowerCase()
}

function extractUsername(text) {
  const match = text.match(/(?:^|\s)@([a-zA-Z0-9_.]{3,32})(?=$|\s)/u)

  if (!match || /^\d+$/.test(match[1])) {
    return null
  }

  return normalizeUsername(match[1])
}

function stripWrappingQuotes(text) {
  const quotePairs = [
    ['"', '"'],
    ["'", "'"],
    ['«', '»'],
    ['“', '”']
  ]

  for (const [left, right] of quotePairs) {
    if (text.startsWith(left) && text.endsWith(right)) {
      return text.slice(left.length, -right.length).trim()
    }
  }

  return text
}

function capitalizeFirst(text) {
  return text ? `${text[0].toUpperCase()}${text.slice(1)}` : text
}

function chooseRandom(items) {
  return items[Math.floor(Math.random() * items.length)]
}

function formatLatencyMs(elapsedMs) {
  const safeElapsedMs = Math.max(0, elapsedMs)

  if (safeElapsedMs >= 1000) {
    return `${(safeElapsedMs / 1000).toFixed(2)} sec`
  }

  return `${Math.round(safeElapsedMs)} ms`
}

function formatLatency(startedAt) {
  return formatLatencyMs(Date.now() - startedAt)
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function isGroupJid(jid) {
  return jid.endsWith('@g.us')
}

function jidToPhone(jid) {
  return jid.split('@')[0].split(':')[0]
}

function normalizeUserJid(jid) {
  if (!jid) {
    return ''
  }

  if (!jid.includes('@')) {
    return `${jid}@s.whatsapp.net`
  }

  const [user, server] = jid.split('@')
  return `${user.split(':')[0]}@${server}`
}

function isSameUser(leftJid, rightJid) {
  return normalizeUserJid(leftJid) === normalizeUserJid(rightJid)
}

function phoneToJid(phone) {
  return `${phone}@s.whatsapp.net`
}

function isPhoneJid(jid) {
  return jid.endsWith('@s.whatsapp.net')
}

function mentionForJid(jid) {
  return `@${jidToPhone(jid)}`
}

function displayTarget(target) {
  return target.startsWith('@') ? target : mentionForJid(target)
}

function getMentions(...targets) {
  return targets.filter((target) => target && target.includes('@') && !target.startsWith('@'))
}

function getParticipantMentionJid(participant) {
  return participant.phoneNumber || participant.id
}

function getParticipantJids(participant) {
  return [participant.id, participant.phoneNumber, participant.lid].filter(Boolean)
}

function getParticipantUsername(participant) {
  return participant.username ? normalizeUsername(participant.username) : null
}

function getBanAliases(targetJid, displayJid, participant) {
  const aliases = [targetJid, displayJid]

  if (participant) {
    aliases.push(...getParticipantJids(participant))

    const username = getParticipantUsername(participant)

    if (username) {
      aliases.push(`@${username}`, username)
    }
  }

  return [...new Set(aliases.filter(Boolean))]
}

function getBotJids(sock) {
  return [sock.user?.id, sock.user?.jid, sock.user?.lid].filter(Boolean)
}

function isBotJid(sock, jid) {
  return Boolean(jid && getBotJids(sock).some((botJid) => isSameUser(jid, botJid)))
}

function isBotParticipant(sock, participant) {
  if (typeof participant === 'string') {
    return isBotJid(sock, participant)
  }

  return getParticipantJids(participant)
    .some((jid) => isBotJid(sock, jid))
}

function getRandomizableParticipants(sock, metadata) {
  return metadata.participants.filter((participant) => !isBotParticipant(sock, participant))
}

function getSenderId(message, sock) {
  if (message.key.participant) {
    return normalizeUserJid(message.key.participant)
  }

  if (message.key.fromMe && sock.user?.id) {
    return normalizeUserJid(sock.user.id)
  }

  return normalizeUserJid(message.key.remoteJid)
}

function findParticipant(metadata, jid) {
  return metadata.participants.find((participant) => {
    return getParticipantJids(participant)
      .some((participantJid) => isSameUser(participantJid, jid))
  })
}

function findParticipantByUsername(metadata, username) {
  const normalizedUsername = normalizeUsername(username)

  return metadata.participants.find((participant) => {
    return getParticipantUsername(participant) === normalizedUsername
  })
}

function isAdmin(metadata, jid) {
  return Boolean(findParticipant(metadata, jid)?.admin)
}

function getStateEntry(groupState, bucket, jid) {
  const normalizedJid = normalizeUserJid(jid)
  const records = groupState[bucket]

  if (records[normalizedJid]) {
    return [normalizedJid, records[normalizedJid]]
  }

  const matchingKey = Object.keys(records).find((key) => isSameUser(key, normalizedJid))
  return matchingKey ? [matchingKey, records[matchingKey]] : [normalizedJid, null]
}

function banRecordMatches(record, target) {
  const normalizedTarget = normalizeUserJid(target)
  const username = target.startsWith('@') ? normalizeUsername(target) : null

  return (record.aliases || []).some((alias) => {
    if (username && normalizeUsername(alias) === username) {
      return true
    }

    return isSameUser(alias, normalizedTarget)
  })
}

function getBanEntryByTarget(groupState, target) {
  const [stateKey, record] = getStateEntry(groupState, 'bans', target)

  if (record) {
    return [stateKey, record]
  }

  const matchingKey = Object.keys(groupState.bans).find((key) => {
    return banRecordMatches(groupState.bans[key], target)
  })

  return matchingKey ? [matchingKey, groupState.bans[matchingKey]] : [stateKey, null]
}

function getParticipantRow(participant, index) {
  const mentionJid = getParticipantMentionJid(participant)
  const phone = jidToPhone(mentionJid)
  const knownName =
    participant.name ||
    participant.notify ||
    participant.verifiedName ||
    knownNames.get(participant.id)
  const adminMark = participant.admin ? ' админ' : ''
  const displayName = isPhoneJid(mentionJid) ? `@${phone}` : (knownName || `@${phone}`)

  return {
    jid: mentionJid,
    text: `${index + 1}. ${displayName}${adminMark}`
  }
}

function buildParticipantsMessages(groupName, participants) {
  const rows = participants.map(getParticipantRow)
  const chunks = []
  let prefix = [
    `Группа: ${groupName || 'без названия'}`,
    `Участников: ${participants.length}`,
    ''
  ].join('\n')
  let lines = []
  let mentions = []

  for (const row of rows) {
    const candidate = `${prefix}${lines.length ? lines.join('\n') + '\n' : ''}${row.text}`

    if (candidate.length > MAX_MESSAGE_LENGTH && lines.length) {
      chunks.push({
        text: `${prefix}${lines.join('\n')}`,
        mentions
      })

      prefix = 'Участники, продолжение:\n'
      lines = []
      mentions = []
    }

    lines.push(row.text)
    mentions.push(row.jid)
  }

  chunks.push({
    text: `${prefix}${lines.join('\n')}`,
    mentions
  })

  return chunks
}

async function sendParticipantsList(sock, chatId) {
  const metadata = await sock.groupMetadata(chatId)
  const participants = [...metadata.participants].sort((a, b) => {
    return jidToPhone(getParticipantMentionJid(a)).localeCompare(jidToPhone(getParticipantMentionJid(b)))
  })
  const messages = buildParticipantsMessages(metadata.subject, participants)

  for (const message of messages) {
    await sock.sendMessage(chatId, message)
  }
}

async function sendRandomWho(sock, chatId, text) {
  const phrase = stripWrappingQuotes(getCommandArgument(text))

  if (!phrase) {
    await sock.sendMessage(chatId, {
      text: 'Напиши так: !кто красавчик'
    })
    return
  }

  const metadata = await sock.groupMetadata(chatId)
  const participants = getRandomizableParticipants(sock, metadata)

  if (!participants.length) {
    await sock.sendMessage(chatId, {
      text: 'Не нашёл участников для рандома.'
    })
    return
  }

  const participant = participants[Math.floor(Math.random() * participants.length)]
  const mentionJid = getParticipantMentionJid(participant)
  const phone = jidToPhone(mentionJid)

  await sock.sendMessage(chatId, {
    text: `${capitalizeFirst(phrase)}: @${phone}`,
    mentions: [mentionJid]
  })
}

async function sendPing(sock, chatId, startedAt) {
  const sendStartedAt = Date.now()
  const response = await sock.sendMessage(chatId, {
    text: 'Я на месте. Считаю задержку...'
  })
  const latency = formatLatency(sendStartedAt || startedAt)

  await sock.sendMessage(chatId, {
    text: `Я на месте. Ответил за ${latency}.`,
    edit: response.key
  })
}

function buildPingReportMessages(duration, samples) {
  const average = samples.reduce((sum, sample) => sum + sample, 0) / samples.length
  const min = Math.min(...samples)
  const max = Math.max(...samples)
  const chunks = []
  const header = [
    `Пинг-тест завершён: ${duration.label}`,
    `Замеров: ${samples.length}`,
    `Среднее: ${formatLatencyMs(average)}`,
    `Минимум: ${formatLatencyMs(min)}`,
    `Максимум: ${formatLatencyMs(max)}`,
    '',
    'По секундам:'
  ].join('\n')
  let currentText = header

  samples.forEach((sample, index) => {
    const line = `${index + 1}с: ${formatLatencyMs(sample)}`
    const candidate = `${currentText}\n${line}`

    if (candidate.length > MAX_MESSAGE_LENGTH) {
      chunks.push(currentText)
      currentText = `Пинг-тест, продолжение:\n${line}`
      return
    }

    currentText = candidate
  })

  chunks.push(currentText)

  return chunks
}

async function safeEditMessage(sock, chatId, key, text) {
  try {
    await sock.sendMessage(chatId, { text, edit: key })
    return true
  } catch (error) {
    console.error('Не удалось отредактировать сообщение:', error)
    return false
  }
}

async function sendTimedPing(sock, chatId, duration) {
  if (duration.error) {
    await sock.sendMessage(chatId, { text: duration.error })
    return
  }

  const progress = await sock.sendMessage(chatId, {
    text: `Пинг-тест запущен на ${duration.label}. Замеряю каждую секунду...`
  })
  const samples = []

  for (let second = 1; second <= duration.seconds; second += 1) {
    await sleep(1000)

    const startedAt = Date.now()
    await safeEditMessage(sock, chatId, progress.key, `Пинг ${second}/${duration.seconds}...`)
    samples.push(Date.now() - startedAt)
  }

  const reportMessages = buildPingReportMessages(duration, samples)
  const [firstReport, ...extraReports] = reportMessages
  const edited = await safeEditMessage(sock, chatId, progress.key, firstReport)

  if (!edited) {
    await sock.sendMessage(chatId, { text: firstReport })
  }

  for (const report of extraReports) {
    await sock.sendMessage(chatId, { text: report })
  }
}

async function sendRandomShip(sock, chatId) {
  const metadata = await sock.groupMetadata(chatId)
  const participants = getRandomizableParticipants(sock, metadata)

  if (participants.length < 2) {
    await sock.sendMessage(chatId, {
      text: 'Для шиппа нужно хотя бы два участника.'
    })
    return
  }

  const first = chooseRandom(participants)
  const second = chooseRandom(participants.filter((participant) => participant.id !== first.id))
  const firstMention = getParticipantMentionJid(first)
  const secondMention = getParticipantMentionJid(second)
  const quote = chooseRandom(SHIP_QUOTES)

  await sock.sendMessage(chatId, {
    text: [
      'Сегодняшний шип:',
      `${mentionForJid(firstMention)} + ${mentionForJid(secondMention)}`,
      '',
      quote
    ].join('\n'),
    mentions: [firstMention, secondMention]
  })
}

function resolveTextTarget(args, metadata) {
  const phone = extractPhoneNumber(args)

  if (phone) {
    const phoneJid = phoneToJid(phone)
    const participant = findParticipant(metadata, phoneJid)

    return {
      displayJid: participant?.phoneNumber || phoneJid,
      participant,
      target: participant?.id || phoneJid
    }
  }

  const username = extractUsername(args)

  if (username) {
    const participant = findParticipantByUsername(metadata, username)

    return {
      displayJid: participant?.phoneNumber || `@${username}`,
      participant,
      target: participant?.id || `@${username}`,
      username
    }
  }

  return null
}

async function resolveTargetJid(sock, chatId, message, args, metadata) {
  const contextInfo = getMessageContextInfo(message)
  const quotedTarget = contextInfo.participant
  const mentionedTarget = contextInfo.mentionedJid?.[0]
  const textTarget = resolveTextTarget(args, metadata)
  const rawTarget = quotedTarget || mentionedTarget || textTarget?.target

  if (!rawTarget) {
    return null
  }

  if (rawTarget.startsWith('@')) {
    return null
  }

  return findParticipant(metadata, rawTarget)?.id || normalizeUserJid(rawTarget)
}

async function requireModerator(sock, chatId, metadata, senderId) {
  if (!isAdmin(metadata, senderId)) {
    await sock.sendMessage(chatId, {
      text: 'Эта команда доступна только админам группы.'
    })
    return false
  }

  if (!isAdmin(metadata, sock.user?.id)) {
    await sock.sendMessage(chatId, {
      text: 'Мне нужны права админа, чтобы модерировать группу.'
    })
    return false
  }

  return true
}

async function removeParticipant(sock, chatId, targetJid) {
  await sock.groupParticipantsUpdate(chatId, [normalizeUserJid(targetJid)], 'remove')
}

async function updateParticipantAdmin(sock, chatId, targetJid, action) {
  await sock.groupParticipantsUpdate(chatId, [normalizeUserJid(targetJid)], action)
}

async function sendTargetRequired(sock, chatId, command) {
  const examples = {
    '!кик': '!кик +77476984501 или ответь !кик на сообщение',
    '!бан': '!бан 3д +77476984501 или ответь !бан 3д на сообщение',
    '!мут': '!мут 2ч +77476984501 или ответь !мут 2ч на сообщение',
    '!варн': '!варн +77476984501 или ответь !варн на сообщение',
    '!добавить': '!добавить +77476984501',
    '!назначить': '!назначить +77476984501 или !назначить @ttfotg',
    '!анбан': '!анбан +77476984501 или !анбан @ttfotg',
    '!разбан': '!разбан +77476984501 или !разбан @ttfotg',
    '!унбан': '!унбан +77476984501 или !унбан @ttfotg',
    '!снять': '!снять +77476984501 чтобы снять админа, или !снять бан +77476984501'
  }

  await sock.sendMessage(chatId, {
    text: `Не понял, кого модерировать. Пример: ${examples[command]}`
  })
}

async function handleAddCommand(sock, chatId, args) {
  const phone = extractPhoneNumber(args)

  if (!phone) {
    await sock.sendMessage(chatId, {
      text: 'Укажи номер, например: !добавить +77476984501'
    })
    return
  }

  const targetJid = phoneToJid(phone)
  const metadata = await sock.groupMetadata(chatId)

  if (isSameUser(targetJid, sock.user?.id)) {
    await sock.sendMessage(chatId, {
      text: 'Я уже здесь.'
    })
    return
  }

  if (findParticipant(metadata, targetJid)) {
    await sock.sendMessage(chatId, {
      text: `${mentionForJid(targetJid)} уже в группе.`,
      mentions: [targetJid]
    })
    return
  }

  try {
    const result = await sock.groupParticipantsUpdate(chatId, [targetJid], 'add')
    const status = result.find((item) => isSameUser(item.jid, targetJid))?.status

    if (status && status !== '200') {
      await sock.sendMessage(chatId, {
        text: `Не получилось добавить ${mentionForJid(targetJid)}. WhatsApp вернул статус ${status}.`,
        mentions: [targetJid]
      })
      return
    }
  } catch (error) {
    await sock.sendMessage(chatId, {
      text: `Не получилось добавить ${mentionForJid(targetJid)}. Возможно, у меня нет прав или пользователь запретил добавление в группы.`,
      mentions: [targetJid]
    })
    throw error
  }

  await sock.sendMessage(chatId, {
    text: `Добавил ${mentionForJid(targetJid)}.`,
    mentions: [targetJid]
  })
}

function getUnbanArgs(command, args) {
  if (UNBAN_COMMANDS.has(command)) {
    return args
  }

  const parts = args.trim().split(/\s+/)

  if (command === '!снять' && parts[0]?.toLowerCase() === 'бан') {
    return parts.slice(1).join(' ').trim()
  }

  return null
}

function resolveUnbanTarget(message, args, metadata) {
  const contextInfo = getMessageContextInfo(message)
  const rawTarget = contextInfo.participant || contextInfo.mentionedJid?.[0]

  if (rawTarget) {
    const participant = findParticipant(metadata, rawTarget)

    return {
      displayJid: participant?.phoneNumber || rawTarget,
      participant,
      target: participant?.id || normalizeUserJid(rawTarget)
    }
  }

  return resolveTextTarget(args, metadata)
}

async function handleUnbanCommand(sock, message, command, args) {
  const chatId = message.key.remoteJid
  const unbanArgs = getUnbanArgs(command, args)

  if (unbanArgs === null) {
    await sock.sendMessage(chatId, {
      text: 'Используй так: !снять бан +77476984501 или !снять бан @ttfotg'
    })
    return
  }

  const metadata = await sock.groupMetadata(chatId)
  const targetInfo = resolveUnbanTarget(message, unbanArgs, metadata)

  if (!targetInfo) {
    await sendTargetRequired(sock, chatId, command)
    return
  }

  const groupState = getGroupState(chatId, false)

  if (!groupState || !Object.keys(groupState.bans).length) {
    await sock.sendMessage(chatId, {
      text: 'Список банов пуст.'
    })
    return
  }

  const lookupTargets = [
    targetInfo.target,
    targetInfo.displayJid,
    targetInfo.username ? `@${targetInfo.username}` : null,
    targetInfo.username
  ].filter(Boolean)
  const [stateKey, ban] = lookupTargets
    .map((target) => getBanEntryByTarget(groupState, target))
    .find(([, record]) => record) || [null, null]

  if (!ban) {
    await sock.sendMessage(chatId, {
      text: `${displayTarget(targetInfo.displayJid)} не найден в списке банов.`,
      mentions: getMentions(targetInfo.displayJid)
    })
    return
  }

  delete groupState.bans[stateKey]
  await saveModerationState()

  await sock.sendMessage(chatId, {
    text: `Снял бан с ${displayTarget(targetInfo.displayJid)}.`,
    mentions: getMentions(targetInfo.displayJid)
  })
}

async function handleAdminRoleCommand(sock, chatId, command, targetJid, displayJid, participant) {
  const shouldPromote = command === '!назначить'
  const action = shouldPromote ? 'promote' : 'demote'
  const alreadyAdmin = Boolean(participant.admin)

  if (shouldPromote && alreadyAdmin) {
    await sock.sendMessage(chatId, {
      text: `${displayTarget(displayJid)} уже админ.`,
      mentions: getMentions(displayJid)
    })
    return
  }

  if (!shouldPromote && !alreadyAdmin) {
    await sock.sendMessage(chatId, {
      text: `${displayTarget(displayJid)} не админ.`,
      mentions: getMentions(displayJid)
    })
    return
  }

  await updateParticipantAdmin(sock, chatId, targetJid, action)
  await sock.sendMessage(chatId, {
    text: shouldPromote
      ? `Назначил ${displayTarget(displayJid)} админом.`
      : `Снял админку с ${displayTarget(displayJid)}.`,
    mentions: getMentions(displayJid)
  })
}

async function handleKickCommand(sock, chatId, targetJid, displayJid = targetJid) {
  await removeParticipant(sock, chatId, targetJid)
  await sock.sendMessage(chatId, {
    text: `Кикнул ${mentionForJid(displayJid)}.`,
    mentions: [displayJid]
  })
}

async function handleBanCommand(sock, chatId, senderId, targetJid, displayJid, duration, metadata) {
  const until = Date.now() + duration.ms
  const groupState = getGroupState(chatId)
  const [stateKey] = getStateEntry(groupState, 'bans', targetJid)
  const participant = findParticipant(metadata, targetJid)

  groupState.bans[stateKey] = {
    aliases: getBanAliases(targetJid, displayJid, participant),
    by: senderId,
    createdAt: Date.now(),
    until
  }
  await saveModerationState()

  if (participant) {
    await removeParticipant(sock, chatId, participant.id)
  }

  await sock.sendMessage(chatId, {
    text: `Забанил ${mentionForJid(displayJid)} на ${duration.label}. До: ${formatUntil(until)}.`,
    mentions: [displayJid]
  })
}

async function handleMuteCommand(sock, chatId, senderId, targetJid, displayJid, duration) {
  const until = Date.now() + duration.ms
  const groupState = getGroupState(chatId)
  const [stateKey] = getStateEntry(groupState, 'mutes', targetJid)

  groupState.mutes[stateKey] = {
    by: senderId,
    createdAt: Date.now(),
    until
  }
  await saveModerationState()

  await sock.sendMessage(chatId, {
    text: `Замутил ${mentionForJid(displayJid)} на ${duration.label}. До: ${formatUntil(until)}.`,
    mentions: [displayJid]
  })
}

async function handleWarnCommand(sock, chatId, senderId, targetJid, displayJid = targetJid) {
  const groupState = getGroupState(chatId)
  const [stateKey, currentWarn] = getStateEntry(groupState, 'warns', targetJid)
  const count = (currentWarn?.count || 0) + 1

  if (count >= WARN_LIMIT) {
    delete groupState.warns[stateKey]
    await saveModerationState()
    await removeParticipant(sock, chatId, targetJid)
    await sock.sendMessage(chatId, {
      text: `${mentionForJid(displayJid)} получил ${WARN_LIMIT}/${WARN_LIMIT} предупреждения и был кикнут.`,
      mentions: [displayJid]
    })
    return
  }

  groupState.warns[stateKey] = {
    by: senderId,
    count,
    updatedAt: Date.now()
  }
  await saveModerationState()

  await sock.sendMessage(chatId, {
    text: `${mentionForJid(displayJid)} получил предупреждение ${count}/${WARN_LIMIT}.`,
    mentions: [displayJid]
  })
}

async function handleModerationCommand(sock, message, command, text, senderId) {
  const chatId = message.key.remoteJid
  const args = getCommandArgument(text)
  const metadata = await sock.groupMetadata(chatId)

  if (!(await requireModerator(sock, chatId, metadata, senderId))) {
    return
  }

  if (command === '!добавить') {
    await handleAddCommand(sock, chatId, args)
    return
  }

  if (UNBAN_COMMANDS.has(command) || getUnbanArgs(command, args) !== null) {
    await handleUnbanCommand(sock, message, command, args)
    return
  }

  const targetJid = await resolveTargetJid(sock, chatId, message, args, metadata)

  if (!targetJid) {
    await sendTargetRequired(sock, chatId, command)
    return
  }

  if (isSameUser(targetJid, sock.user?.id)) {
    await sock.sendMessage(chatId, {
      text: 'Я себя модерировать не буду.'
    })
    return
  }

  const participant = findParticipant(metadata, targetJid)
  const targetActionJid = participant?.id || targetJid
  const targetDisplayJid = participant?.phoneNumber || targetJid

  if (!participant && command !== '!бан') {
    await sock.sendMessage(chatId, {
      text: `Не нашёл ${mentionForJid(targetJid)} среди участников группы.`,
      mentions: [targetJid]
    })
    return
  }

  if (command === '!назначить' || command === '!снять') {
    await handleAdminRoleCommand(sock, chatId, command, targetActionJid, targetDisplayJid, participant)
    return
  }

  if (command === '!кик') {
    await handleKickCommand(sock, chatId, targetActionJid, targetDisplayJid)
    return
  }

  if (command === '!бан') {
    const duration = parseDurationFromArgs(args)

    if (!duration) {
      await sock.sendMessage(chatId, {
        text: 'Укажи срок бана, например: !бан 3д'
      })
      return
    }

    await handleBanCommand(sock, chatId, senderId, targetActionJid, targetDisplayJid, duration, metadata)
    return
  }

  if (command === '!мут') {
    const duration = parseDurationFromArgs(args)

    if (!duration) {
      await sock.sendMessage(chatId, {
        text: 'Укажи срок мута, например: !мут 2ч или !мут 12д'
      })
      return
    }

    await handleMuteCommand(sock, chatId, senderId, targetActionJid, targetDisplayJid, duration)
    return
  }

  if (command === '!варн') {
    await handleWarnCommand(sock, chatId, senderId, targetActionJid, targetDisplayJid)
  }
}

async function enforceStoredModeration(sock, message) {
  const chatId = message.key.remoteJid

  if (!isGroupJid(chatId)) {
    return false
  }

  await pruneExpiredGroupState(chatId)

  const groupState = getGroupState(chatId, false)

  if (!groupState) {
    return false
  }

  const senderId = getSenderId(message, sock)
  const [, ban] = getBanEntryByTarget(groupState, senderId)

  if (ban && ban.until > Date.now()) {
    try {
      await removeParticipant(sock, chatId, senderId)
    } catch (error) {
      console.error('Не удалось удалить забаненного участника:', error)
    }

    return true
  }

  const [, mute] = getStateEntry(groupState, 'mutes', senderId)

  if (mute && mute.until > Date.now()) {
    try {
      await sock.sendMessage(chatId, { delete: message.key })
    } catch (error) {
      console.error('Не удалось удалить сообщение замьюченного участника:', error)
    }

    return true
  }

  return false
}

async function enforceBansOnParticipantUpdate(sock, event) {
  if (event.action !== 'add') {
    return
  }

  await pruneExpiredGroupState(event.id)

  const groupState = getGroupState(event.id, false)

  if (!groupState) {
    return
  }

  for (const participant of event.participants) {
    const participantJid = normalizeUserJid(participant.id || participant)
    const displayJid = participant.phoneNumber || participantJid
    const username = typeof participant === 'string' ? null : getParticipantUsername(participant)
    const lookupTargets = [
      participantJid,
      displayJid,
      ...(typeof participant === 'string' ? [] : getParticipantJids(participant)),
      username ? `@${username}` : null,
      username
    ].filter(Boolean)
    const [, ban] = lookupTargets
      .map((target) => getBanEntryByTarget(groupState, target))
      .find(([, record]) => record) || [participantJid, null]

    if (!ban || ban.until <= Date.now()) {
      continue
    }

    try {
      await removeParticipant(sock, event.id, participantJid)
      await sock.sendMessage(event.id, {
        text: `${mentionForJid(displayJid)} в бане до ${formatUntil(ban.until)}, поэтому удалён из группы.`,
        mentions: [displayJid]
      })
    } catch (error) {
      console.error('Не удалось удалить вернувшегося забаненного участника:', error)
    }
  }
}

async function sendWelcomeIfBotAdded(sock, event) {
  if (event.action !== 'add') {
    return
  }

  const botWasAdded = event.participants.some((participant) => isBotParticipant(sock, participant))

  if (!botWasAdded) {
    return
  }

  await sock.sendMessage(event.id, {
    text: 'Привет, я botHelper, созданный by ttfotg. Я на месте.'
  })
}

async function handleMessage(sock, message) {
  const startedAt = Date.now()
  const chatId = message.key.remoteJid
  const senderId = getSenderId(message, sock)
  const text = getPlainText(message.message)
  const command = normalizeCommand(text)
  const args = getCommandArgument(text)

  if (message.pushName && senderId) {
    knownNames.set(senderId, message.pushName)
  }

  if (await enforceStoredModeration(sock, message)) {
    return
  }

  if (
    !PARTICIPANT_COMMANDS.has(command) &&
    command !== WHO_COMMAND &&
    command !== SHIP_COMMAND &&
    command !== PING_COMMAND &&
    !MODERATION_COMMANDS.has(command)
  ) {
    return
  }

  if (command === PING_COMMAND) {
    if (!args) {
      await sendPing(sock, chatId, startedAt)
      return
    }

    const duration = parseTimedPingDuration(args)

    if (!duration) {
      await sock.sendMessage(chatId, {
        text: 'Напиши так: !пинг 5с, !пинг 10сек, !пинг 1мин, !пинг 1м, !пинг 1ч или !пинг 1час'
      })
      return
    }

    await sendTimedPing(sock, chatId, duration)
    return
  }

  if (!isGroupJid(chatId)) {
    await sock.sendMessage(chatId, {
      text: 'Команда работает только в группе.'
    })
    return
  }

  if (PARTICIPANT_COMMANDS.has(command)) {
    await sendParticipantsList(sock, chatId)
    return
  }

  if (command === WHO_COMMAND) {
    await sendRandomWho(sock, chatId, text)
    return
  }

  if (command === SHIP_COMMAND) {
    await sendRandomShip(sock, chatId)
    return
  }

  if (MODERATION_COMMANDS.has(command)) {
    await handleModerationCommand(sock, message, command, text, senderId)
  }
}

async function startBot() {
  moderationState = await loadModerationState()
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const { version } = await fetchLatestBaileysVersion()
  const sock = makeWASocket({
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    browser: ['WhatsappHelper', 'Chrome', '1.0.0'],
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    version
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('\nОтсканируй QR в WhatsApp: Linked devices -> Link a device\n')
      qrcode.generate(qr, { small: true })
    }

    if (connection === 'open') {
      console.log('Бот подключен. Команды: !участники, !пользователи, !люди, !кто, !шипперить, !пинг, !кик, !бан, !мут, !варн, !добавить, !назначить, !снять, !унбан')
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut

      console.log(`Соединение закрыто. Переподключение: ${shouldReconnect ? 'да' : 'нет'}`)

      if (shouldReconnect) {
        startBot().catch((error) => {
          console.error('Не удалось переподключиться:', error)
        })
      }
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') {
      return
    }

    for (const message of messages) {
      if (!message.message) {
        continue
      }

      try {
        await handleMessage(sock, message)
      } catch (error) {
        console.error('Ошибка обработки сообщения:', error)
      }
    }
  })

  sock.ev.on('group-participants.update', async (event) => {
    try {
      await sendWelcomeIfBotAdded(sock, event)
      await enforceBansOnParticipantUpdate(sock, event)
    } catch (error) {
      console.error('Ошибка обработки изменения участников:', error)
    }
  })
}

startBot().catch((error) => {
  console.error('Не удалось запустить бота:', error)
  process.exitCode = 1
})
