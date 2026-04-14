/**
 * whatsapp.js
 * Motor real de WhatsApp usando @wppconnect-team/wppconnect
 * Cada instância é uma sessão isolada por userId+instanceId
 */
const wppconnect = require('@wppconnect-team/wppconnect');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

// Map of active sessions: key = instanceId
const sessions = new Map();

// Callbacks set by server.js
let onMessageCallback = null;
let onQrCallback = null;
let onConnectedCallback = null;
let onDisconnectedCallback = null;

function setCallbacks({ onMessage, onQr, onConnected, onDisconnected }) {
  onMessageCallback = onMessage;
  onQrCallback = onQr;
  onConnectedCallback = onConnected;
  onDisconnectedCallback = onDisconnected;
}

function formatMsg(m) {
  if (!m) return '';
  const t = m.type;
  
  // Se for texto simples, retorna o corpo
  if (t === 'chat' || t === 'message') {
    return m.body || '';
  }

  // Mapeamento de mídias para não bugar o layout com base64
  if (t === 'image') return '📷 [Imagem]';
  if (t === 'video') return '🎥 [Vídeo]';
  if (t === 'audio' || t === 'ptt') return '🎤 [Áudio]';
  if (t === 'document') return '📄 [Arquivo]';
  if (t === 'sticker') return '👾 [Figurinha]';
  if (t === 'vcard' || t === 'multi_vcard') return '📇 [Contato]';
  if (t === 'location') return '📍 [Localização]';
  
  // Fallback para seguranção contra textos gigantes (base64)
  if (typeof m.body === 'string' && m.body.length > 5000) return `[${t}]`;
  
  return m.body || `[${t}]`;
}

/**
 * Start a WPP session for a given instanceId.
 * Generates QR Code and fires callbacks as state changes.
 */
async function startSession(instanceId, instanceName) {
  if (sessions.has(instanceId)) {
    console.log(`[WPP] Session ${instanceId} already exists.`);
    return;
  }

  console.log(`[WPP] Starting session: ${instanceId} (${instanceName})`);

  try {
    const client = await wppconnect.create({
      session: instanceId,
      folderNameToken: path.join(__dirname, 'sessions'),
      catchQR: (base64Qr, asciiQR, attempts, urlCode) => {
        console.log(`[WPP] QR Code generated for ${instanceId} (attempt ${attempts})`);
        if (onQrCallback) onQrCallback(instanceId, base64Qr);
      },
      statusFind: (statusSession, session) => {
        console.log(`[WPP] Status for ${instanceId}: ${statusSession}`);
        // 'notLogged' just means we are waiting for QR code
      },
      headless: true,
      devtools: false,
      useChrome: true,
      debug: false,
      logQR: false,
      browserArgs: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
      ],
      puppeteerOptions: {
        executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        headless: true,
      },
      autoClose: 0,
    });

    sessions.set(instanceId, client);

    // Get phone number after connecting
    const me = await client.getHostDevice();
    const phone = me?.id?.user ? `+${me.id.user}` : null;
    console.log(`[WPP] Session ${instanceId} connected. Phone: ${phone}`);

    if (onConnectedCallback) onConnectedCallback(instanceId, phone);

    // Load existing chats from WhatsApp history
    loadExistingChats(instanceId, client);

    // Listen for incoming messages
    client.onMessage(async (message) => {
      if (message.isGroupMsg) return;
      if (message.fromMe) return;
      // Filtros de notificações chatas do sistema
      if (['e2e_notification', 'notification_template', 'gp2', 'call_log', 'ciphertext'].includes(message.type)) return;

      const bodyFormatted = formatMsg(message);
      if (!bodyFormatted) return;

      console.log(`[WPP] Message from ${message.from}: ${bodyFormatted}`);
      if (onMessageCallback) {
        onMessageCallback(instanceId, {
          from: message.from,
          name: message.sender?.pushname || message.from.split('@')[0],
          body: bodyFormatted,
          type: message.type,
          id: message.id,
        });
      }
    });

    // Listen for disconnection
    client.onStateChange((state) => {
      console.log(`[WPP] State change for ${instanceId}: ${state}`);
      if (['UNPAIRED', 'CONFLICT', 'UNLAUNCHED'].includes(state)) {
        sessions.delete(instanceId);
        if (onDisconnectedCallback) onDisconnectedCallback(instanceId);
      }
    });

  } catch (error) {
    console.error(`[WPP] Error starting session ${instanceId}:`, error.message);
    sessions.delete(instanceId);
    if (onDisconnectedCallback) onDisconnectedCallback(instanceId);
  }
}

/**
 * Load existing WhatsApp chats and their last messages into our DB via callback
 */
async function loadExistingChats(instanceId, client) {
  try {
    console.log(`[WPP] Loading existing chats for ${instanceId}...`);

    const allChats = await client.getAllChats();
    const privateChats = allChats.filter(c => !c.isGroup && !c.id.includes('@g.us'));

    console.log(`[WPP] Found ${privateChats.length} private chats`);

    for (const chat of privateChats.slice(0, 50)) {
      try {
        const phoneNum = chat.id.replace('@c.us', '');
        const contactName = chat.name || chat.formattedTitle || phoneNum;
        
        // Load messages for this specific chat
        const chatMessages = await client.getMessages(chat.id._serialized, { count: 20 }).catch(() => []);
        let msgs = Array.isArray(chatMessages) ? chatMessages : [];
        
        // Filter out system trash
        msgs = msgs.filter(m => !m.isGroupMsg && !['e2e_notification', 'notification_template', 'gp2', 'call_log', 'ciphertext'].includes(m.type));
        
        if (msgs.length === 0) continue;

        const lastMsgObj = msgs[msgs.length - 1];
        const lastMsgBody = formatMsg(lastMsgObj);

        if (onMessageCallback) {
          onMessageCallback(instanceId, {
            from: `${phoneNum}@c.us`,
            name: contactName,
            body: lastMsgBody,
            type: 'chat',
            id: `history_${phoneNum}`,
            isHistory: true,
            historyMessages: msgs.map(m => ({
              body: formatMsg(m),
              fromMe: m.fromMe,
              t: m.t,
            })).filter(m => m.body),
          });
        }
      } catch (chatErr) {
        console.error(`[WPP] Error in chat ${chat.id}:`, chatErr.message);
      }
    }

    console.log(`[WPP] Finished loading chat history for ${instanceId}`);
  } catch (err) {
    console.error(`[WPP] Error loading existing chats:`, err.message);
  }
}

/**
 * Send a text message via an active session
 */
async function sendMessage(instanceId, toPhone, message) {
  const client = sessions.get(instanceId);
  if (!client) {
    console.error(`[WPP] No active session for ${instanceId}`);
    return false;
  }
  try {
    // Format: number@c.us
    const phone = toPhone.replace(/\D/g, '') + '@c.us';
    await client.sendText(phone, message);
    console.log(`[WPP] Message sent to ${phone} via ${instanceId}`);
    return true;
  } catch (error) {
    console.error(`[WPP] Error sending message:`, error.message);
    return false;
  }
}

/**
 * Disconnect a session cleanly
 */
async function disconnectSession(instanceId) {
  const client = sessions.get(instanceId);
  if (client) {
    try {
      await client.logout();
      await client.close();
    } catch (e) { /* ignore */ }
    sessions.delete(instanceId);
    console.log(`[WPP] Session ${instanceId} disconnected.`);
  }
}

function getSession(instanceId) {
  return sessions.get(instanceId) || null;
}

module.exports = { startSession, sendMessage, disconnectSession, getSession, setCallbacks };
